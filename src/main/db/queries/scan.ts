/**
 * Scan bookkeeping shared by the worker (conn #2) and the main process: meta keys, scan
 * generations, unchanged-file stamping, prune and orphan cleanup. All SQL for scanning lives here so the pipeline module stays testable.
 */
import type { ScanSummary } from "../../../shared/types/scan";
import type { DbValue, DatabaseHandle } from "../open";

/** `meta` keys written by the data layer. */
export const META_SCHEMA_VERSION = "schema_version";
export const META_LAST_SCAN_GENERATION = "last_scan_generation";
export const META_LAST_SCAN_AT = "last_scan_at";
export const META_LAST_SCAN_SUMMARY = "last_scan_summary";

/** Bound for `IN (...)` lists so a statement never exceeds SQLite's parameter limit. */
export const SQL_BATCH_SIZE = 250;

export function getMeta(db: DatabaseHandle, key: string): string | null {
  const row = db.prepare<{ value: string }>("SELECT value FROM meta WHERE key = :key").get({ key });
  return row?.value ?? null;
}

export function setMeta(db: DatabaseHandle, key: string, value: string): void {
  db.prepare(
    "INSERT INTO meta(key, value) VALUES (:key, :value) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run({ key, value });
}

export function getMetaNumber(db: DatabaseHandle, key: string): number | null {
  const raw = getMeta(db, key);
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Reserves the next scan generation: read-modify-write `meta.last_scan_generation` inside the
 * caller's transaction. Every scanned row is stamped with it, and prune deletes rows whose
 * stamp is older.
 */
export function nextScanGeneration(db: DatabaseHandle): number {
  const current = getMetaNumber(db, META_LAST_SCAN_GENERATION) ?? 0;
  const next = current + 1;
  setMeta(db, META_LAST_SCAN_GENERATION, String(next));
  return next;
}

export function readScanSummary(db: DatabaseHandle): ScanSummary | null {
  const raw = getMeta(db, META_LAST_SCAN_SUMMARY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ScanSummary;
  } catch {
    return null;
  }
}

export function writeScanSummary(db: DatabaseHandle, summary: ScanSummary): void {
  setMeta(db, META_LAST_SCAN_AT, String(summary.endedAt));
  setMeta(db, META_LAST_SCAN_SUMMARY, JSON.stringify(summary));
}

export interface ExistingFile {
  id: number;
  path: string;
  file_size: number;
  file_mtime: number;
}

/** Looks up the (path, size, mtime) of already-indexed files; used by the diff stage. */
export function lookupExistingFiles(db: DatabaseHandle, paths: readonly string[]): Map<string, ExistingFile> {
  const found = new Map<string, ExistingFile>();
  for (let start = 0; start < paths.length; start += SQL_BATCH_SIZE) {
    const batch = paths.slice(start, start + SQL_BATCH_SIZE);
    if (batch.length === 0) continue;
    const params: Record<string, DbValue> = {};
    const placeholders = batch.map((path, index) => {
      params[`p${index}`] = path;
      return `:p${index}`;
    });
    const rows = db
      .prepare<ExistingFile>(
        `SELECT id, path, file_size, file_mtime FROM tracks WHERE path IN (${placeholders.join(", ")})`,
      )
      .all(params);
    for (const row of rows) found.set(row.path, row);
  }
  return found;
}

/** Marks unchanged files as seen by this scan generation (stat-only rescan fast path). */
export function stampUnchangedFiles(db: DatabaseHandle, scanId: number, paths: readonly string[]): number {
  let stamped = 0;
  for (let start = 0; start < paths.length; start += SQL_BATCH_SIZE) {
    const batch = paths.slice(start, start + SQL_BATCH_SIZE);
    if (batch.length === 0) continue;
    const params: Record<string, DbValue> = { scanId };
    const placeholders = batch.map((path, index) => {
      params[`p${index}`] = path;
      return `:p${index}`;
    });
    const result = db
      .prepare(
        `UPDATE tracks SET last_seen_scan = :scanId, missing = 0
         WHERE path IN (${placeholders.join(", ")}) AND last_seen_scan < :scanId`,
      )
      .run(params);
    stamped += result.changes;
  }
  return stamped;
}

/**
 * Marks tracks of a root that this scan generation did not see as `missing = 1` instead of
 * deleting the rows.
 *
 * Why: `playlist_items`, `play_history` and the art table reference `tracks` with
 * ON DELETE CASCADE, so a hard delete silently destroys user-owned playlist entries when a
 * file is moved, renamed or a drive is unplugged. Keeping the row keeps that data; the
 * library, search and album/artist aggregates already exclude `missing = 1`, and a track
 * that reappears is restored in place by the next scan's upsert.
 */
export function pruneUnseenTracks(db: DatabaseHandle, rootId: number, scanId: number): number {
  const result = db
    .prepare(
      `UPDATE tracks SET missing = 1
       WHERE root_id = :rootId AND last_seen_scan < :scanId AND missing = 0`,
    )
    .run({ rootId, scanId });
  return result.changes;
}

export interface OrphanCleanupResult {
  albumsRemoved: number;
  artistsRemoved: number;
  artRemoved: number;
  /** Cache-relative paths of art files whose rows were deleted; the caller unlinks them. */
  artRelPaths: string[];
}

export interface OrphanCleanupOptions {
  /**
   * Delete unreferenced `art` rows (default). The scan worker turns this off: it has no access
   * to the art cache directory, so deleting the rows there would strand the cache files with
   * nothing left to name them. The main process deletes those rows after the scan instead and
   * unlinks the files it gets back.
   */
  art?: boolean;
}

/**
 * Deletes albums/artists/art with no remaining references. Runs after prune, never touches
 * user files (only rows and cached art files).
 */
export function cleanupOrphans(
  db: DatabaseHandle,
  options: OrphanCleanupOptions = {},
): OrphanCleanupResult {
  const albums = db
    .prepare(
      "DELETE FROM albums WHERE id NOT IN (SELECT album_id FROM tracks WHERE album_id IS NOT NULL)",
    )
    .run();
  const artists = db
    .prepare(
      `DELETE FROM artists
       WHERE id NOT IN (SELECT artist_id FROM tracks WHERE artist_id IS NOT NULL)
         AND id NOT IN (SELECT album_artist_id FROM albums WHERE album_artist_id IS NOT NULL)`,
    )
    .run();
  const removedArt =
    options.art === false
      ? []
      : (db
          .prepare(
            `DELETE FROM art
             WHERE id NOT IN (SELECT art_id FROM tracks WHERE art_id IS NOT NULL)
               AND id NOT IN (SELECT art_id FROM albums WHERE art_id IS NOT NULL)
             RETURNING rel_path`,
          )
          .all() as Array<{ rel_path: string }>);
  return {
    albumsRemoved: albums.changes,
    artistsRemoved: artists.changes,
    artRemoved: removedArt.length,
    artRelPaths: removedArt.map((row) => row.rel_path),
  };
}

/** Full-scan prune + orphan cleanup in one transaction. */
export function pruneAndCleanup(
  db: DatabaseHandle,
  roots: readonly number[],
  scanId: number,
  options: OrphanCleanupOptions = {},
): { tracksRemoved: number } & OrphanCleanupResult {
  return db.transaction(() => {
    let tracksRemoved = 0;
    for (const rootId of roots) tracksRemoved += pruneUnseenTracks(db, rootId, scanId);
    const cleanup = cleanupOrphans(db, options);
    return { tracksRemoved, ...cleanup };
  });
}
