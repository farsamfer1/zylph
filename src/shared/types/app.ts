/**
 * App-level aggregate types owned by the data layer: library statistics for the Home view
 *. `AppInfo` itself stays in `src/shared/ipc.ts`.
 */
import type { EpochMs } from "./common";

export interface LibraryStats {
  trackCount: number;
  albumCount: number;
  artistCount: number;
  playlistCount: number;
  favoriteCount: number;
  totalDurationMs: number;
  /** Sum of `file_size` for indexed, non-missing tracks. */
  libraryBytes: number;
  /** Size of `<userData>/zylph.db` plus its `-wal` file, in bytes. */
  databaseBytes: number;
  lastScanAt: EpochMs | null;
  missingCount: number;
}
