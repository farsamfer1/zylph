import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LibraryService } from "../../../src/main/library/service";
import { createTempWorkspace, type TempWorkspace } from "../../fixtures/harness";
import { makeFixtureLibrary, removeFixtureLibrary, type FixtureLibrary } from "../../fixtures/makeLibrary";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await (cleanups.pop() as () => Promise<void>)();
});

describe("LibraryService (the IPC layer's data facade)", () => {
  it("honours ZYLP_USER_DATA_DIR before any explicit root (test-mode contract)", async () => {
    const workspace = await createTempWorkspace();
    const previous = process.env.ZYLP_USER_DATA_DIR;
    process.env.ZYLP_USER_DATA_DIR = workspace.userDataDir;
    const service = new LibraryService();
    try {
      expect(service.dbPath).toBe(join(workspace.userDataDir, "zylph.db"));
      expect(service.artCacheDir).toBe(join(workspace.userDataDir, "cache", "art"));
      expect(service.getStats().trackCount).toBe(0);
      expect(service.listRoots()).toEqual([]);
    } finally {
      service.close();
      if (previous === undefined) delete process.env.ZYLP_USER_DATA_DIR;
      else process.env.ZYLP_USER_DATA_DIR = previous;
      await workspace.cleanup();
    }
  });

  it("exposes queries, roots, file paths and art paths for the protocol handler", async () => {
    const workspace = await createTempWorkspace();
    const bundle: { workspace: TempWorkspace; library: FixtureLibrary } = {
      workspace,
      library: await makeFixtureLibrary({ root: join(workspace.root, "music") }),
    };
    const service = new LibraryService({
      userDataDir: join(workspace.root, "userData"),
      ignorePaths: [join(workspace.root, "userData")],
    });
    cleanups.push(async () => {
      service.close();
      await removeFixtureLibrary(bundle.library);
      await workspace.cleanup();
    });

    const root = service.addRoot(bundle.library.root);
    expect(service.listRoots()).toHaveLength(1);
    const summary = await service.scanner.run({ full: true });
    expect(summary.tracksAdded).toBe(bundle.library.expected.trackCount);

    const page = service.queryTracks({ offset: 0, limit: 5 });
    expect(page.total).toBe(bundle.library.expected.trackCount);
    expect(page.items.length).toBe(5);
    const first = page.items[0];
    expect(first).toBeDefined();
    expect(service.getTrack(first?.id as number)?.title).toBe(first?.title);
    expect(service.listAlbums({ offset: 0, limit: 100 }).total).toBe(8);
    expect(service.listArtists({ offset: 0, limit: 100 }).total).toBe(8);
    expect(service.search({ text: "glass" }).tracks.length).toBeGreaterThanOrEqual(0);
    expect(service.getStats().lastScanAt).not.toBeNull();

    const trackPath = service.trackFilePath(first?.id as number);
    expect(trackPath).toBeTruthy();
    expect(trackPath?.endsWith(".wav")).toBe(true);
    expect(service.trackFilePath(999_999)).toBeNull();

    const artId = service.db.prepare<{ id: number }>("SELECT id FROM art LIMIT 1").get()?.id;
    const artPath = service.artFilePath(artId as number);
    expect(artPath).toBeTruthy();
    expect((await readdir(join(service.artCacheDir, "tmp"))).length).toBe(0);
    expect(service.artFilePath(999_999)).toBeNull();

    expect(service.markTrackMissing(first?.id as number)).toBe(true);
    expect(service.getStats().missingCount).toBe(1);
    const savedArtPath = artPath as string;
    expect(await service.removeRoot(root.id)).toBe(true);
    expect(service.listRoots()).toEqual([]);
    expect(service.queryTracks({ offset: 0, limit: 1 }).total).toBe(0);
    // Removing a root must not leave orphaned albums/artists/art rows or cover files behind.
    const remaining = (sql: string): number =>
      Number(service.db.prepare<{ n: number }>(sql).get()?.n ?? -1);
    expect(remaining("SELECT count(*) AS n FROM albums")).toBe(0);
    expect(remaining("SELECT count(*) AS n FROM artists")).toBe(0);
    expect(remaining("SELECT count(*) AS n FROM art")).toBe(0);
    await expect(stat(savedArtPath)).rejects.toThrow();
  }, 120_000);


  it("removing a root during a scan stops that scan instead of failing it", async () => {
    const workspace = await createTempWorkspace();
    const library = await makeFixtureLibrary({
      root: join(workspace.root, "music"),
      count: 300,
      durationSeconds: 0.02,
      includeJunk: false,
    });
    const service = new LibraryService({
      userDataDir: join(workspace.root, "userData"),
      ignorePaths: [join(workspace.root, "userData")],
    });
    cleanups.push(async () => {
      service.close();
      await removeFixtureLibrary(library);
      await workspace.cleanup();
    });
    const root = service.addRoot(library.root);
    const scan = service.scanner.run({ full: true });

    // Deleting the root row while the worker is still upserting its files used to fail the
    // whole scan with a foreign-key error and leave the index half-written.
    expect(await service.removeRoot(root.id)).toBe(true);
    const summary = await scan;
    expect(summary.state).toBe("cancelled");
    expect(service.scanner.getStatus().lastError).toBeNull();
    expect(service.listRoots()).toEqual([]);
  }, 120_000);

  it("removes tracks on request, cascading playlist/history rows and orphaned art", async () => {
    const workspace = await createTempWorkspace();
    const library = await makeFixtureLibrary({
      root: join(workspace.root, "music"),
      count: 1,
      artEvery: 1,
    });
    const service = new LibraryService({
      userDataDir: join(workspace.root, "userData"),
      ignorePaths: [join(workspace.root, "userData")],
    });
    cleanups.push(async () => {
      service.close();
      await removeFixtureLibrary(library);
      await workspace.cleanup();
    });

    service.addRoot(library.root);
    await service.scanner.run({ full: true });

    const track = service.queryTracks({ offset: 0, limit: 1 }).items[0];
    expect(track).toBeDefined();
    const trackId = track?.id as number;
    const art = service.db
      .prepare<{ rel_path: string }>("SELECT rel_path FROM art LIMIT 1")
      .get();
    expect(art).toBeDefined();
    const artPath = join(service.artCacheDir, art?.rel_path as string);
    expect((await stat(artPath)).size).toBeGreaterThan(0);

    // References that must not outlive an explicit removal.
    service.db
      .prepare("INSERT INTO playlists (name, created_at, updated_at) VALUES ('Mix', 1, 1)")
      .run();
    const playlistId = service.db
      .prepare<{ id: number }>("SELECT id FROM playlists WHERE name = 'Mix'")
      .get()?.id as number;
    service.db
      .prepare(
        "INSERT INTO playlist_items (playlist_id, track_id, position, added_at) VALUES (:playlist, :track, 0, 1)",
      )
      .run({ playlist: playlistId, track: trackId });
    service.db
      .prepare(
        "INSERT INTO play_history (track_id, played_at, ms_played, completed, source) VALUES (:track, 1, 100, 1, 'library')",
      )
      .run({ track: trackId });

    const result = await service.removeTracks([trackId]);
    expect(result).toEqual({ removed: 1, albumsRemoved: 1, artistsRemoved: 1 });

    const count = (sql: string): number =>
      Number(service.db.prepare<{ n: number }>(sql).get()?.n ?? -1);
    expect(service.getTrack(trackId)).toBeNull();
    expect(service.getStats().trackCount).toBe(0);
    expect(count("SELECT count(*) AS n FROM playlist_items")).toBe(0);
    expect(count("SELECT count(*) AS n FROM play_history")).toBe(0);
    expect(count("SELECT count(*) AS n FROM albums")).toBe(0);
    expect(count("SELECT count(*) AS n FROM artists")).toBe(0);
    expect(count("SELECT count(*) AS n FROM art")).toBe(0);
    await expect(stat(artPath)).rejects.toThrow();

    // Idempotent: removing the same id twice is not an error.
    expect(await service.removeTracks([trackId])).toEqual({
      removed: 0,
      albumsRemoved: 0,
      artistsRemoved: 0,
    });
  }, 120_000);
});
