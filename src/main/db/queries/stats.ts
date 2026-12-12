/**
 * Library statistics for the Home view.
 * Counts exclude `missing = 1` rows; `missingCount` reports them separately.
 */
import type { LibraryStats } from "../../../shared/types/app";
import { databaseBytes, type DatabaseHandle } from "../open";

export interface LibraryStatsOptions {
  /** Absolute database path, used for `databaseBytes` (main file + WAL). */
  dbPath?: string;
}

interface CountsRow {
  track_count: number;
  album_count: number;
  artist_count: number;
  playlist_count: number;
  total_duration_ms: number;
  library_bytes: number;
  missing_count: number;
  favorite_count: number;
}

const COUNTS_SQL = `
  SELECT
    (SELECT count(*) FROM tracks WHERE missing = 0) AS track_count,
    (SELECT count(*) FROM albums AS al WHERE EXISTS (SELECT 1 FROM tracks AS t WHERE t.album_id = al.id AND t.missing = 0)) AS album_count,
    (SELECT count(*) FROM artists AS ar WHERE EXISTS (SELECT 1 FROM tracks AS t WHERE t.artist_id = ar.id AND t.missing = 0)) AS artist_count,
    (SELECT count(*) FROM playlists) AS playlist_count,
    (SELECT count(*) FROM favorites) AS favorite_count,
    (SELECT coalesce(sum(duration_ms), 0) FROM tracks WHERE missing = 0) AS total_duration_ms,
    (SELECT coalesce(sum(file_size), 0) FROM tracks WHERE missing = 0) AS library_bytes,
    (SELECT count(*) FROM tracks WHERE missing = 1) AS missing_count`;

/** Current library statistics; `lastScanAt` comes from `meta` (written at scan finalize). */
export function getLibraryStats(db: DatabaseHandle, options: LibraryStatsOptions = {}): LibraryStats {
  const counts = db.prepare<CountsRow>(COUNTS_SQL).get();
  const lastScanRow = db
    .prepare<{ value: string }>("SELECT value FROM meta WHERE key = 'last_scan_at'")
    .get();
  const lastScanAt = lastScanRow ? Number(lastScanRow.value) : Number.NaN;
  return {
    trackCount: Number(counts?.track_count ?? 0),
    albumCount: Number(counts?.album_count ?? 0),
    artistCount: Number(counts?.artist_count ?? 0),
    playlistCount: Number(counts?.playlist_count ?? 0),
    favoriteCount: Number(counts?.favorite_count ?? 0),
    totalDurationMs: Number(counts?.total_duration_ms ?? 0),
    libraryBytes: Number(counts?.library_bytes ?? 0),
    databaseBytes: options.dbPath ? databaseBytes(options.dbPath) : 0,
    lastScanAt: Number.isFinite(lastScanAt) && lastScanAt > 0 ? lastScanAt : null,
    missingCount: Number(counts?.missing_count ?? 0),
  };
}
