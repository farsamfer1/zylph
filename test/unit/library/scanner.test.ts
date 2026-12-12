import { chmod, mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkFtsIntegrity } from "../../../src/main/db/migrate";
import { databaseBytes, openDatabase } from "../../../src/main/db/open";
import { listAlbums } from "../../../src/main/db/queries/albums";
import { listArtists } from "../../../src/main/db/queries/artists";
import { getLibraryStats } from "../../../src/main/db/queries/stats";
import { queryTracks } from "../../../src/main/db/queries/tracks";
import { Scanner, ScannerError, type ScanWorkerFactory } from "../../../src/main/library/scanner";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";
import type { ScanProgress } from "../../../src/shared/types/scan";
import { createTempWorkspace, seedScanRoot, type TempWorkspace } from "../../fixtures/harness";
import {
  RTL_TITLES,
  UNICODE_TITLES,
  makeFixtureLibrary,
  removeFixtureLibrary,
  writeWavTrack,
  type FixtureLibrary,
  type MakeLibraryOptions,
} from "../../fixtures/makeLibrary";

interface Setup {
  workspace: TempWorkspace;
  library: FixtureLibrary;
  scanner: Scanner;
  close(): Promise<void>;
}

const created: Setup[] = [];

async function setup(options: Omit<MakeLibraryOptions, "root"> = {}): Promise<Setup> {
  const workspace = await createTempWorkspace();
  const library = await makeFixtureLibrary({ root: join(workspace.root, "music"), ...options });
  seedScanRoot(workspace.dbPath, library.root);
  const scanner = new Scanner({
    dbPath: workspace.dbPath,
    artCacheDir: workspace.artCacheDir,
    ignorePaths: [workspace.userDataDir],
  });
  const setupValue: Setup = {
    workspace,
    library,
    scanner,
    async close(): Promise<void> {
      scanner.close();
      await removeFixtureLibrary(library);
      await workspace.cleanup();
    },
  };
  created.push(setupValue);
  return setupValue;
}

afterEach(async () => {
  while (created.length > 0) {
    const current = created.pop();
    await current?.close();
  }
});

function trackTitles(dbPath: string): string[] {
  const db = openDatabase({ path: dbPath });
  try {
    return queryTracks(db, { offset: 0, limit: 1000 }).items.map((track) => track.title);
  } finally {
    db.close();
  }
}

function trackState(dbPath: string): Array<{ path: string; updatedAt: number; title: string }> {
  const db = openDatabase({ path: dbPath });
  try {
    return db
      .prepare<{ path: string; updated_at: number; title: string }>(
        "SELECT path, updated_at, title FROM tracks ORDER BY path",
      )
      .all()
      .map((row) => ({ path: row.path, updatedAt: row.updated_at, title: row.title }));
  } finally {
    db.close();
  }
}

describe("Scanner — full scan", () => {
  it("indexes the varied fixture, reports skips, and builds albums/artists/art", async () => {
    const { scanner, workspace, library } = await setup();
    const progress: ScanProgress[] = [];
    scanner.onProgress((event) => progress.push(event));

    const summary = await scanner.run({ full: true });

    expect(summary.state).toBe("done");
    expect(summary.full).toBe(true);
    expect(summary.tracksAdded).toBe(library.expected.trackCount);
    expect(summary.tracksUpdated).toBe(0);
    expect(summary.tracksRemoved).toBe(0);
    expect(summary.errorCount).toBe(4);
    expect(summary.skipped).toBe(7);
    expect(summary.skipReasons["unsupported-extension"]).toBe(3);
    expect(summary.skipReasons["unreadable"]).toBe(1);
    const parseFailures =
      (summary.skipReasons["corrupt"] ?? 0) +
      (summary.skipReasons["no-audio"] ?? 0) +
      (summary.skipReasons["zero-duration"] ?? 0);
    expect(parseFailures).toBe(3);

    // Progress is monotonic and ends on a terminal stage.
    expect(progress.length).toBeGreaterThan(0);
    let last = -1;
    for (const event of progress) {
      expect(event.filesProcessed).toBeGreaterThanOrEqual(last);
      last = event.filesProcessed;
      expect(event.scanId).toBe(summary.scanId);
    }
    expect(progress.at(-1)?.stage).toBe("done");
    expect(progress.at(-1)?.state).toBe("idle");

    // Progress names the root it is walking, which is what the Settings row shows.
    const walkedRoots = new Set(
      progress.map((event) => event.currentRootId).filter((id): id is number => id !== null),
    );
    expect([...walkedRoots], "scanned root ids").toEqual([1]);

    const db = scanner.getDatabase();
    expect(getLibraryStats(db, { dbPath: workspace.dbPath }).trackCount).toBe(library.expected.trackCount);
    expect(listAlbums(db, { offset: 0, limit: 100 }).total).toBe(8);
    expect(listArtists(db, { offset: 0, limit: 100 }).total).toBe(8);

    // Unicode and RTL titles/paths round-trip byte-identically.
    const titles = queryTracks(db, { offset: 0, limit: 1000 }).items.map((track) => track.title);
    expect(titles).toContain(UNICODE_TITLES[0]);
    expect(titles).toContain(RTL_TITLES[0]);
    const unicodeRow = db
      .prepare<{ path: string; title: string }>("SELECT path, title FROM tracks WHERE title = :title")
      .get({ title: UNICODE_TITLES[0] });
    expect(unicodeRow?.path).toContain("Sigur Rós — Ágætis byrjun");
    expect(Buffer.from(unicodeRow?.title ?? "", "utf8").equals(Buffer.from(UNICODE_TITLES[0], "utf8"))).toBe(true);
    for (const track of library.tracks) expect(titles).toContain(track.title);
    for (const title of [...UNICODE_TITLES, ...RTL_TITLES]) {
      if (library.tracks.some((track) => track.title === title)) expect(titles).toContain(title);
    }

    // ReplayGain and codec metadata made it through normalisation.
    const tagRow = db
      .prepare<{ gain_track_db: number; is_lossless: number; codec: string; duration_ms: number }>(
        "SELECT gain_track_db, is_lossless, codec, duration_ms FROM tracks WHERE title = 'Esja Track 1'",
      )
      .get();
    expect(tagRow?.gain_track_db).toBeCloseTo(-7.25, 2);
    expect(tagRow?.is_lossless).toBe(1);
    expect(tagRow?.codec).toBe("wav");
    expect(tagRow?.duration_ms).toBe(500);

    // Art: two unique pictures deduped into two cache files, album art promoted.
    const artRows = db.prepare<{ id: number; rel_path: string }>("SELECT id, rel_path FROM art ORDER BY id").all();
    expect(artRows).toHaveLength(2);
    for (const art of artRows) {
      const file = join(workspace.artCacheDir, art.rel_path);
      expect((await stat(file)).size).toBeGreaterThan(0);
      expect(art.rel_path).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{64}\.jpg$/);
    }
    const albums = listAlbums(db, { offset: 0, limit: 100 }).items;
    expect(albums.find((album) => album.title === "Ágætis byrjun")?.artId).toBeTruthy();
    expect(albums.find((album) => album.title === "Homogenic")?.artId).toBeTruthy();
    expect(albums.find((album) => album.title === "Esja")?.artId).toBeNull();
    expect(await readdir(join(workspace.artCacheDir, "tmp"))).toEqual([]);

    // The scan summary is persisted for a restart.
    expect(scanner.getStatus().lastSummary?.tracksAdded).toBe(library.expected.trackCount);
    checkFtsIntegrity(db);
    expect(databaseBytes(workspace.dbPath)).toBeGreaterThan(0);
  }, 60_000);

  it("records last_scan_at and last_scan_summary in meta, surviving a reopen", async () => {
    const { scanner, workspace } = await setup();
    const summary = await scanner.run({ full: true });
    scanner.close();
    const reopened = new Scanner({ dbPath: workspace.dbPath, artCacheDir: workspace.artCacheDir });
    try {
      const status = reopened.getStatus();
      expect(status.lastSummary?.scanId).toBe(summary.scanId);
      expect(status.lastSummary?.tracksAdded).toBe(summary.tracksAdded);
      const stats = getLibraryStats(reopened.getDatabase(), { dbPath: workspace.dbPath });
      expect(stats.lastScanAt).toBe(summary.endedAt);
    } finally {
      reopened.close();
    }
  }, 60_000);

  it("never scans the ignored userData directory even when it sits inside a root", async () => {
    const { scanner, workspace } = await setup();
    await writeWavTrack(join(workspace.userDataDir, "cache", "stray.wav"), { title: "Stray", artist: "A", album: "B" });
    const summary = await scanner.run({ full: true });
    expect(summary.tracksAdded).toBe(14);
    expect(trackTitles(workspace.dbPath)).not.toContain("Stray");
  }, 60_000);
});

describe("Scanner — incremental rescans", () => {
  it("leaves an unchanged library untouched on rescan", async () => {
    const { scanner, workspace } = await setup();
    await scanner.run({ full: true });
    const before = trackState(workspace.dbPath);
    const startedAt = performance.now();
    const summary = await scanner.run();
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(8000);
    expect(summary.unchanged).toBe(14);
    expect(summary.tracksAdded).toBe(0);
    expect(summary.tracksUpdated).toBe(0);
    expect(summary.tracksRemoved).toBe(0);
    expect(trackState(workspace.dbPath)).toEqual(before);
    const db = scanner.getDatabase();
    expect(queryTracks(db, { offset: 0, limit: 10 }).total).toBe(14);
    expect(databaseBytes(workspace.dbPath)).toBeGreaterThan(0);
  }, 60_000);

  it("touches only the rows of the 10 changed files", async () => {
    const { scanner, workspace, library } = await setup();
    await scanner.run({ full: true });
    const before = trackState(workspace.dbPath);

    const changed = library.tracks.slice(0, 10);
    for (const track of changed) {
      await writeWavTrack(track.filePath, {
        title: `Changed ${track.index} — 改変`,
        artist: track.artist,
        album: track.album,
        albumArtist: track.albumArtist,
        trackNo: track.trackNo,
        durationSeconds: 0.6,
      });
    }
    const summary = await scanner.run();
    expect(summary.tracksUpdated).toBe(10);
    expect(summary.tracksAdded).toBe(0);
    expect(summary.tracksRemoved).toBe(0);
    expect(summary.unchanged).toBe(14 - 10);

    const after = trackState(workspace.dbPath);
    expect(after).toHaveLength(before.length);
    const changedPaths = new Set(changed.map((track) => track.filePath));
    for (const row of after) {
      const previous = before.find((item) => item.path === row.path);
      expect(previous).toBeDefined();
      if (changedPaths.has(row.path)) {
        expect(row.updatedAt).toBeGreaterThan(previous?.updatedAt ?? Number.POSITIVE_INFINITY);
        expect(row.title.startsWith("Changed ")).toBe(true);
      } else {
        expect(row).toEqual(previous);
      }
    }
    const db = scanner.getDatabase();
    expect(
      db.prepare("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'changed'").all().length,
    ).toBeGreaterThanOrEqual(10);
    expect(db.prepare("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH '改変'").all()).toHaveLength(10);
    checkFtsIntegrity(db);
  }, 60_000);

  it("prunes deleted files and orphaned albums/artists on a full rescan", async () => {
    const { scanner, library } = await setup();
    await scanner.run({ full: true });
    const removedTracks = library.tracks.filter((track) => track.artist === "Hania Rani");
    expect(removedTracks.length).toBe(3);
    for (const track of removedTracks) await unlink(track.filePath);
    const newFile = join(library.root, "library", "New Artist", "New Album", "new.wav");
    await writeWavTrack(newFile, { title: "Brand New", artist: "New Artist", album: "New Album", durationSeconds: 0.4 });

    const summary = await scanner.run({ full: true });
    expect(summary.tracksRemoved).toBe(3);
    expect(summary.tracksAdded).toBe(1);
    const db = scanner.getDatabase();
    const albumsAfter = listAlbums(db, { offset: 0, limit: 100 });
    expect(albumsAfter.items.map((album) => album.title)).not.toContain("Esja");
    expect(albumsAfter.items.map((album) => album.title)).toContain("New Album");
    const artistsAfter = listArtists(db, { offset: 0, limit: 100 });
    expect(artistsAfter.items.map((artist) => artist.name)).not.toContain("Hania Rani");
    expect(queryTracks(db, { offset: 0, limit: 1000 }).total).toBe(12);
    checkFtsIntegrity(db);
  }, 60_000);

  it("reconciles deletions during an incremental prune scan", async () => {
    const { scanner, workspace, library } = await setup();
    await scanner.run({ full: true });
    const removedTracks = library.tracks.filter((track) => track.artist === "Hania Rani");
    expect(removedTracks.length).toBe(3);
    for (const track of removedTracks) await unlink(track.filePath);

    // The launch-time reconcile scan is incremental (unchanged files are not re-extracted)
    // but still runs prune. This is the cheap path that notices files deleted while closed.
    const summary = await scanner.run({ reconcile: true });
    expect(summary.full).toBe(false);
    expect(summary.tracksAdded).toBe(0);
    expect(summary.tracksRemoved).toBe(3);
    expect(summary.unchanged).toBe(11);
    const stats = getLibraryStats(scanner.getDatabase(), { dbPath: workspace.dbPath });
    expect(stats.missingCount).toBe(3);
    expect(stats.trackCount).toBe(11);
    expect(queryTracks(scanner.getDatabase(), { offset: 0, limit: 100 }).total).toBe(11);
    checkFtsIntegrity(scanner.getDatabase());
  }, 60_000);

  it("clears play-time missing flags on the next successful scan", async () => {
    const { scanner, workspace } = await setup();
    await scanner.run({ full: true });
    const db = scanner.getDatabase();
    const first = queryTracks(db, { offset: 0, limit: 1 }).items[0];
    expect(first).toBeDefined();
    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: first?.id ?? 0 });
    expect(getLibraryStats(db, { dbPath: workspace.dbPath }).missingCount).toBe(1);
    await scanner.run();
    expect(getLibraryStats(db, { dbPath: workspace.dbPath }).missingCount).toBe(0);
  }, 60_000);

  it("cancellation commits complete batches, skips prune and leaves a readable index", async () => {
    const { scanner, workspace } = await setup({ count: 600, durationSeconds: 0.03, includeJunk: false });
    const progress: ScanProgress[] = [];
    let cancelRequested = false;
    scanner.onProgress((event) => {
      progress.push(event);
      if (!cancelRequested && event.filesProcessed >= 120) {
        cancelRequested = true;
        scanner.cancel();
      }
    });
    const summary = await scanner.run({ full: true });
    expect(summary.state).toBe("cancelled");
    expect(scanner.getStatus().state).toBe("idle");
    expect(progress.at(-1)?.stage).toBe("cancelled");
    expect(summary.filesProcessed).toBeGreaterThan(0);
    expect(summary.filesProcessed).toBeLessThan(600);
    expect(summary.tracksRemoved).toBe(0);

    const db = openDatabase({ path: workspace.dbPath });
    try {
      const integrity = db.prepare<{ integrity_check: string }>("PRAGMA integrity_check").get();
      expect(integrity?.integrity_check).toBe("ok");
      const count = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks").get()?.count as number;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(600);
      expect(db.prepare<{ count: number }>("SELECT count(DISTINCT path) AS count FROM tracks").get()?.count).toBe(count);
      expect(db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks WHERE title = ''").get()?.count).toBe(0);
      checkFtsIntegrity(db);
    } finally {
      db.close();
    }
    // A new scan can start afterwards and completes normally.
    const resumed = await scanner.run({ full: true });
    expect(resumed.state).toBe("done");
    expect(resumed.tracksAdded).toBeLessThanOrEqual(600);
  }, 120_000);
});

describe("Scanner — state and guards", () => {
  it("rejects a concurrent scan and a scan without roots", async () => {
    const { scanner } = await setup({ count: 200, durationSeconds: 0.02, includeJunk: false });
    const running = scanner.run({ full: true });
    expect(() => scanner.start()).toThrowError(ScannerError);
    try {
      scanner.start();
    } catch (error) {
      expect((error as ScannerError).code).toBe("SCAN_IN_PROGRESS");
    }
    await running;

    const emptyWorkspace = await createTempWorkspace();
    const emptyScanner = new Scanner({ dbPath: emptyWorkspace.dbPath, artCacheDir: emptyWorkspace.artCacheDir });
    try {
      expect(() => emptyScanner.start()).toThrowError(ScannerError);
      try {
        emptyScanner.start();
      } catch (error) {
        expect((error as ScannerError).code).toBe("INVALID_REQUEST");
      }
    } finally {
      emptyScanner.close();
      await emptyWorkspace.cleanup();
    }
  }, 120_000);

  it("a follow-up scan queued from the terminal progress event still runs", async () => {
    const { scanner } = await setup({ count: 40, durationSeconds: 0.02, includeJunk: false });

    // src/main/index.ts queues a follow-up when a watched file changes during a scan, and
    // starts it from the terminal progress event — i.e. synchronously inside finish(). The
    // worker's own terminal event still reports the run as in flight (state "running"), so
    // only the scanner's terminal event is a legal start point; the new run must then survive
    // the previous run's teardown.
    const terminalStates: string[] = [];
    let followUp: Promise<unknown> | null = null;
    const unsubscribe = scanner.onProgress((progress) => {
      if (progress.stage !== "done" && progress.stage !== "cancelled") return;
      terminalStates.push(progress.state);
      if (followUp !== null || scanner.getStatus().state !== "idle") return;
      followUp = scanner.run({ full: true });
    });
    try {
      const first = await scanner.run({ full: true });
      expect(first.state).toBe("done");
      // Both terminal events reach the listener; the first one is not a start point.
      expect(terminalStates).toEqual(["running", "idle"]);

      // The follow-up gets its own generation and its own summary; it must not be cancelled
      // or resolved with the previous scan's result.
      const deadline = Date.now() + 20_000;
      for (;;) {
        const status = scanner.getStatus();
        if (status.state === "idle" && (status.lastSummary?.scanId ?? 0) > first.scanId) break;
        if (Date.now() > deadline) {
          throw new Error(
            `follow-up scan never completed: state=${status.state} scanId=${status.lastSummary?.scanId ?? 0} (first=${first.scanId}) error=${status.lastError ?? "none"}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const status = scanner.getStatus();
      expect(status.lastError).toBeNull();
      expect(status.lastSummary?.scanId).toBe(first.scanId + 1);
      expect(status.lastSummary?.state).toBe("done");
      expect(status.lastSummary?.filesProcessed).toBe(first.filesProcessed);
      await followUp;
    } finally {
      unsubscribe();
    }
  }, 30_000);

  it("does not prune tracks of an unavailable root on an unspecified full scan", async () => {
    const workspace = await createTempWorkspace();
    const scanner = new Scanner({ dbPath: workspace.dbPath, artCacheDir: workspace.artCacheDir });
    try {
      const db = scanner.getDatabase();
      seedRoot(db, { path: workspace.root });
      const gonePath = join(workspace.root, "missing-drive");
      const goneRoot = seedRoot(db, { path: gonePath });
      seedTrack(db, {
        rootId: goneRoot,
        path: join(gonePath, "a.flac"),
        title: "OnUnplugged",
        artist: "X",
        album: "Y",
      });
      db.prepare("UPDATE tracks SET last_seen_scan = 0").run();

      // The drop-to-add path starts an unspecified full scan; walking the missing drive
      // as an empty folder would mark its whole library missing.
      await scanner.run({ full: true });
      const row = db.prepare<{ missing: number }>("SELECT missing FROM tracks WHERE title = 'OnUnplugged'").get();
      expect(row?.missing).toBe(0);
    } finally {
      scanner.close();
      await workspace.cleanup();
    }
  }, 30_000);

  it("worker creation failure hands the slot back instead of wedging in running", async () => {
    const workspace = await createTempWorkspace();
    const scanner = new Scanner({
      dbPath: workspace.dbPath,
      artCacheDir: workspace.artCacheDir,
      workerFactory: () => {
        throw new Error("boom factory");
      },
    });
    try {
      seedScanRoot(workspace.dbPath, workspace.root);
      expect(() => scanner.start({ full: true })).toThrow("boom factory");
      expect(scanner.getStatus().state).toBe("idle");
    } finally {
      scanner.close();
      await workspace.cleanup();
    }
  });

  it("a failed scan emits a terminal failed progress event while idle", async () => {
    const workspace = await createTempWorkspace();
    const stages: string[] = [];
    const workerFactory: ScanWorkerFactory = () => {
      let onMessage: ((...args: unknown[]) => void) | null = null;
      return {
        on: (event, listener) => {
          if (event === "message") onMessage = listener as (...args: unknown[]) => void;
          return undefined;
        },
        postMessage: (message) => {
          if ((message as { type?: string }).type === "start") {
            onMessage?.({ type: "failed", message: "worker boom" });
          }
        },
        terminate: () => undefined,
      };
    };
    const scanner = new Scanner({ dbPath: workspace.dbPath, artCacheDir: workspace.artCacheDir, workerFactory });
    try {
      seedScanRoot(workspace.dbPath, workspace.root);
      scanner.onProgress((progress) => stages.push(`${progress.stage}:${progress.state}`));
      scanner.start({ full: true });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(scanner.getStatus().state).toBe("idle");
      expect(scanner.getStatus().lastError).toBe("worker boom");
      // The queued watch follow-up in main starts from a terminal progress event, so a
      // failure must produce one too (previously the queue flag stuck and the change was lost).
      expect(stages).toContain("failed:idle");
    } finally {
      scanner.close();
      await workspace.cleanup();
    }
  });

  it("sweeps unreferenced, stale art files and keeps referenced ones", async () => {
    const { scanner, workspace } = await setup();
    await scanner.run({ full: true });
    const db = scanner.getDatabase();
    const referenced = db.prepare<{ rel_path: string }>("SELECT rel_path FROM art").all();
    expect(referenced).toHaveLength(2);
    const orphan = join(workspace.artCacheDir, "ff", "orphan.jpg");
    await (await import("node:fs/promises")).mkdir(join(workspace.artCacheDir, "ff"), { recursive: true });
    await writeFile(orphan, "x");
    await (await import("node:fs/promises")).utimes(orphan, new Date(0), new Date(0));
    const removed = await scanner.sweepArtCache();
    expect(removed).toBe(1);
    for (const art of referenced) await expect(stat(join(workspace.artCacheDir, art.rel_path))).resolves.toBeTruthy();
    await expect(stat(orphan)).rejects.toThrow();
  }, 60_000);

  it("unlinks cached art whose rows a prune removed", async () => {
    const { scanner, workspace } = await setup();
    await scanner.run({ full: true });
    const db = scanner.getDatabase();

    // An art row nothing references any more is what a changed cover leaves behind: the
    // prune stage drops the row, and the cache file must go with it (the main process owns
    // the cache directory, so the scan worker must not delete the row on its own).
    const relPath = join("aa", "changed-cover.jpg");
    await mkdir(join(workspace.artCacheDir, "aa"), { recursive: true });
    const artFile = join(workspace.artCacheDir, relPath);
    await writeFile(artFile, "x");
    db.prepare(
      `INSERT INTO art(hash, mime, width, height, byte_size, rel_path, created_at)
       VALUES (:hash, 'image/jpeg', 1, 1, 1, :relPath, :now)`,
    ).run({ hash: "changed-cover", relPath, now: Date.now() });

    const summary = await scanner.run({ full: true });
    expect(summary.state).toBe("done");
    await expect(stat(artFile)).rejects.toThrow();
    expect(db.prepare("SELECT count(*) AS total FROM art WHERE rel_path = :relPath").get({ relPath })).toEqual({
      total: 0,
    });
  }, 60_000);

  it("restores permissions for the unreadable fixture on cleanup (fixture helper contract)", async () => {
    const { library } = await setup();
    for (const path of library.unreadableFiles) {
      await chmod(path, 0o000);
      await expect(stat(path)).resolves.toBeTruthy();
    }
    await removeFixtureLibrary(library);
    await expect(rm(library.root, { recursive: true, force: true })).resolves.toBeUndefined();
  }, 60_000);
});
