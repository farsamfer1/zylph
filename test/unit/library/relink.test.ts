import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../../src/main/db/migrate";
import { openDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import { relinkMissingTracks } from "../../../src/main/library/relink";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";
import { createTempWorkspace, type TempWorkspace } from "../../fixtures/harness";

/**
 * Relink is the repair path for a moved library: a missing row may point at a file under the
 * chosen folder only when the filename/size evidence is unambiguous, and the update may never
 * collide with the `UNIQUE(path)` owner. User data (playlists, history, favourites) hangs off
 * the track id, so relinking touches exactly `path`, `root_id` and `missing`.
 */

interface TrackSnapshot {
  path: string;
  root_id: number;
  missing: number;
  file_size: number;
}

async function writeFileAt(path: string, contents: string): Promise<number> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents, "utf8");
  return Buffer.byteLength(contents, "utf8");
}

function snapshot(db: DatabaseHandle, trackId: number): TrackSnapshot | undefined {
  return db
    .prepare<TrackSnapshot>("SELECT path, root_id, missing, file_size FROM tracks WHERE id = :id")
    .get({ id: trackId });
}

function countForTrack(db: DatabaseHandle, table: string, trackId: number): number {
  const row = db
    .prepare<{ count: number }>(`SELECT count(*) AS count FROM ${table} WHERE track_id = :id`)
    .get({ id: trackId });
  return row?.count ?? 0;
}

describe("relinkMissingTracks", () => {
  let workspace: TempWorkspace;
  let db: DatabaseHandle;
  let oldRootId: number;
  let newRootId: number;

  beforeEach(async () => {
    workspace = await createTempWorkspace("zylph-relink-");
    db = openDatabase({ path: workspace.dbPath });
    migrate(db);
    oldRootId = seedRoot(db, { path: join(workspace.root, "old") });
    newRootId = seedRoot(db, { path: join(workspace.root, "new") });
  });

  afterEach(async () => {
    db.close();
    await workspace.cleanup();
  });

  it("relinks a moved album folder and keeps user data on the same rows", async () => {
    const oldAlbum = join(workspace.root, "old", "Album");
    const newAlbum = join(workspace.root, "new", "Album");
    const firstSize = await writeFileAt(join(newAlbum, "01 First.flac"), "aaaa");
    const secondSize = await writeFileAt(join(newAlbum, "02 Second.mp3"), "bbbbbb");
    const thirdSize = await writeFileAt(join(newAlbum, "03 THIRD.FLAC"), "cccccccc");

    const first = seedTrack(db, {
      rootId: oldRootId,
      path: join(oldAlbum, "01 First.flac"),
      title: "First",
      artist: "Hania Rani",
      album: "Esja",
      fileSize: firstSize,
      missing: true,
    });
    const second = seedTrack(db, {
      rootId: oldRootId,
      path: join(oldAlbum, "02 Second.mp3"),
      title: "Second",
      artist: "Hania Rani",
      album: "Esja",
      fileSize: secondSize,
      missing: true,
    });
    const third = seedTrack(db, {
      rootId: oldRootId,
      path: join(oldAlbum, "03 Third.flac"),
      title: "Third",
      artist: "Hania Rani",
      album: "Esja",
      fileSize: thirdSize,
      missing: true,
    });

    // User data that must survive: playlist item, play history row and a Loved entry.
    db.prepare("INSERT INTO playlists(name, created_at, updated_at) VALUES ('Esja mix', 1, 1)").run();
    db.prepare(
      "INSERT INTO playlist_items(playlist_id, track_id, position, added_at) VALUES (1, :id, 0, 1)",
    ).run({ id: first });
    db.prepare("INSERT INTO play_history(track_id, played_at, ms_played) VALUES (:id, 1, 1000)").run({
      id: first,
    });
    db.prepare("INSERT INTO favorites(track_id, created_at) VALUES (:id, 1)").run({ id: first });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 3, stillMissing: 0, scannedFiles: 3 });

    const relinkedFirst = snapshot(db, first);
    expect(relinkedFirst?.path).toBe(join(newAlbum, "01 First.flac"));
    expect(relinkedFirst?.root_id).toBe(newRootId);
    expect(relinkedFirst?.missing).toBe(0);
    expect(relinkedFirst?.file_size).toBe(firstSize);

    expect(snapshot(db, second)?.path).toBe(join(newAlbum, "02 Second.mp3"));
    expect(snapshot(db, second)?.root_id).toBe(newRootId);
    expect(snapshot(db, second)?.missing).toBe(0);
    // Case-insensitive filename matching also covers an upper-case audio extension.
    expect(snapshot(db, third)?.path).toBe(join(newAlbum, "03 THIRD.FLAC"));
    expect(snapshot(db, third)?.root_id).toBe(newRootId);
    expect(snapshot(db, third)?.missing).toBe(0);

    // Same track ids, so the playlist/history/favourite rows are still attached.
    expect(countForTrack(db, "playlist_items", first)).toBe(1);
    expect(countForTrack(db, "play_history", first)).toBe(1);
    expect(countForTrack(db, "favorites", first)).toBe(1);
  });

  it("does not guess when two files share a basename", async () => {
    const firstSize = await writeFileAt(join(workspace.root, "new", "A", "01 Intro.flac"), "aaaa");
    const secondSize = await writeFileAt(join(workspace.root, "new", "B", "01 Intro.flac"), "aaaa");
    expect(secondSize).toBe(firstSize);

    const oldPath = join(workspace.root, "old", "Album", "01 Intro.flac");
    const trackId = seedTrack(db, {
      rootId: oldRootId,
      path: oldPath,
      title: "Intro",
      fileSize: firstSize,
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 0, stillMissing: 1, scannedFiles: 2 });
    expect(snapshot(db, trackId)?.path).toBe(oldPath);
    expect(snapshot(db, trackId)?.missing).toBe(1);
  });

  it("does not let two missing rows claim the same file", async () => {
    const size = await writeFileAt(join(workspace.root, "new", "02 Reprise.flac"), "bbbb");
    const firstId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "A", "02 Reprise.flac"),
      title: "Reprise",
      fileSize: size,
      missing: true,
    });
    const secondId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "B", "02 Reprise.flac"),
      title: "Reprise",
      fileSize: size,
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 0, stillMissing: 2, scannedFiles: 1 });
    expect(snapshot(db, firstId)?.missing).toBe(1);
    expect(snapshot(db, secondId)?.missing).toBe(1);
  });

  it("uses the stored byte size to disambiguate duplicate basenames", async () => {
    const small = await writeFileAt(join(workspace.root, "new", "A", "song.flac"), "aaaa");
    const big = await writeFileAt(join(workspace.root, "new", "B", "song.flac"), "bbbbbbbb");
    expect(small).not.toBe(big);

    const trackId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "Album", "song.flac"),
      title: "Song",
      fileSize: small,
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 1, stillMissing: 0, scannedFiles: 2 });
    expect(snapshot(db, trackId)?.path).toBe(join(workspace.root, "new", "A", "song.flac"));
    expect(snapshot(db, trackId)?.root_id).toBe(newRootId);
    expect(snapshot(db, trackId)?.missing).toBe(0);
  });

  it("ignores non-audio files in the chosen folder", async () => {
    // A stem-only matcher would wrongly pick these up; they are not indexable files.
    await writeFileAt(join(workspace.root, "new", "loose", "song.txt"), "abcdefgh");
    await writeFileAt(join(workspace.root, "new", "loose", "cover.jpg"), "x");

    const oldPath = join(workspace.root, "old", "loose", "song.flac");
    const trackId = seedTrack(db, {
      rootId: oldRootId,
      path: oldPath,
      title: "Song",
      fileSize: 8,
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    // Both regular files are walked (scannedFiles) but neither is an audio candidate.
    expect(result).toEqual({ canceled: false, relinked: 0, stillMissing: 1, scannedFiles: 2 });
    expect(snapshot(db, trackId)?.path).toBe(oldPath);
    expect(snapshot(db, trackId)?.missing).toBe(1);
  });

  it("skips a path that an existing track row already owns", async () => {
    const occupied = join(workspace.root, "new", "Album", "01.flac");
    const size = await writeFileAt(occupied, "aaaa");
    const residentId = seedTrack(db, {
      rootId: newRootId,
      path: occupied,
      title: "Resident",
      fileSize: size,
    });
    const missingId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "Album", "01.flac"),
      title: "Moved",
      fileSize: size,
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 0, stillMissing: 1, scannedFiles: 1 });
    // The resident row is untouched and the UNIQUE(path) owner is still the missing row's
    // old path, not the occupied one.
    const resident = snapshot(db, residentId);
    expect(resident?.path).toBe(occupied);
    expect(resident?.missing).toBe(0);
    expect(snapshot(db, missingId)?.path).toBe(join(workspace.root, "old", "Album", "01.flac"));
    expect(snapshot(db, missingId)?.missing).toBe(1);
  });

  it("returns zeros for a missing folder without throwing", async () => {
    const oldPath = join(workspace.root, "old", "Album", "gone.flac");
    const trackId = seedTrack(db, {
      rootId: oldRootId,
      path: oldPath,
      title: "Gone",
      missing: true,
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "does-not-exist"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 0, stillMissing: 1, scannedFiles: 0 });
    expect(snapshot(db, trackId)?.path).toBe(oldPath);
    expect(snapshot(db, trackId)?.missing).toBe(1);
  });

  it("reports stillMissing for rows whose file was not found", async () => {
    const aSize = await writeFileAt(join(workspace.root, "new", "a.flac"), "aaaa");
    const bSize = await writeFileAt(join(workspace.root, "new", "b.flac"), "bbbbb");
    const aId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "a.flac"),
      title: "A",
      fileSize: aSize,
      missing: true,
    });
    const bId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "b.flac"),
      title: "B",
      fileSize: bSize,
      missing: true,
    });
    const absentId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "c.flac"),
      title: "C",
      missing: true,
    });
    const presentId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "d.flac"),
      title: "D",
    });

    const result = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
    });

    expect(result).toEqual({ canceled: false, relinked: 2, stillMissing: 1, scannedFiles: 2 });
    expect(snapshot(db, aId)?.missing).toBe(0);
    expect(snapshot(db, bId)?.missing).toBe(0);
    expect(snapshot(db, absentId)?.missing).toBe(1);
    // A non-missing track is never counted in stillMissing.
    expect(snapshot(db, presentId)?.missing).toBe(0);
    const remaining = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks WHERE missing = 1").get();
    expect(remaining?.count).toBe(1);
  });

  it("honours cancellation and the walked-file cap", async () => {
    const size = await writeFileAt(join(workspace.root, "new", "a.flac"), "aaaa");
    await writeFileAt(join(workspace.root, "new", "b.flac"), "bbbb");
    await writeFileAt(join(workspace.root, "new", "c.flac"), "cccc");
    const aId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "a.flac"),
      title: "A",
      fileSize: size,
      missing: true,
    });
    const bId = seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "b.flac"),
      title: "B",
      fileSize: size,
      missing: true,
    });
    seedTrack(db, {
      rootId: oldRootId,
      path: join(workspace.root, "old", "c.flac"),
      title: "C",
      fileSize: size,
      missing: true,
    });

    const cancelled = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
      isCancelled: () => true,
    });
    expect(cancelled).toEqual({ canceled: false, relinked: 0, stillMissing: 3, scannedFiles: 0 });

    // Deterministic sorted walk: the cap keeps a.flac only.
    const limited = await relinkMissingTracks({
      db,
      directory: join(workspace.root, "new"),
      rootId: newRootId,
      limit: 1,
    });
    expect(limited.scannedFiles).toBe(1);
    expect(limited.relinked).toBe(1);
    expect(limited.stillMissing).toBe(2);
    expect(snapshot(db, aId)?.missing).toBe(0);
    expect(snapshot(db, bId)?.missing).toBe(1);
  });
});
