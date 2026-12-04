/**
 * Scan-root queries. Scanning itself never modifies
 * files: a root is just an allowlisted directory path.
 */
import type { ScanRoot } from "../../../shared/types/scan";
import { mapScanRootRow, type ScanRootRow } from "../mappers";
import type { DatabaseHandle } from "../open";

const ROOT_SELECT = `
  SELECT r.id, r.path, r.added_at, count(t.id) AS track_count
  FROM scan_roots AS r
  LEFT JOIN tracks AS t ON t.root_id = r.id AND t.missing = 0`;

/** All roots with their live (non-missing) track counts. */
export function listRoots(db: DatabaseHandle): ScanRoot[] {
  const rows = db
    .prepare<ScanRootRow>(`${ROOT_SELECT} GROUP BY r.id ORDER BY r.path COLLATE NOCASE ASC`)
    .all();
  return rows.map(mapScanRootRow);
}

export function getRoot(db: DatabaseHandle, id: number): ScanRoot | null {
  const row = db
    .prepare<ScanRootRow>(`${ROOT_SELECT} WHERE r.id = :id GROUP BY r.id`)
    .get({ id });
  return row ? mapScanRootRow(row) : null;
}

/** Roots selected for a scan: all when `ids` is empty/undefined. */
export function getRootsForScan(db: DatabaseHandle, ids?: number[]): Array<{ id: number; path: string }> {
  if (ids && ids.length > 0) {
    const placeholders = ids.map((_, index) => `:id${index}`);
    const params: Record<string, number> = {};
    ids.forEach((id, index) => {
      params[`id${index}`] = id;
    });
    return db
      .prepare<{ id: number; path: string }>(
        `SELECT id, path FROM scan_roots WHERE id IN (${placeholders.join(", ")}) ORDER BY id ASC`,
      )
      .all(params);
  }
  return db.prepare<{ id: number; path: string }>("SELECT id, path FROM scan_roots ORDER BY id ASC").all();
}

/**
 * Adds a root. Idempotent on `path` (UNIQUE): re-adding returns the existing row so the UI
 * can just refresh. The path must already be absolute and normalised by the caller.
 */
export function addRoot(db: DatabaseHandle, path: string, now: number): ScanRoot {
  db.prepare("INSERT INTO scan_roots(path, added_at) VALUES (:path, :now) ON CONFLICT(path) DO NOTHING").run({
    path,
    now,
  });
  const row = db
    .prepare<{ id: number; path: string; added_at: number }>(
      "SELECT id, path, added_at FROM scan_roots WHERE path = :path",
    )
    .get({ path });
  if (!row) throw new Error(`Failed to add scan root ${path}`);
  return { id: row.id, path: row.path, addedAt: row.added_at, trackCount: 0 };
}

/** Removes a root; `ON DELETE CASCADE` removes its tracks and their FTS rows. */
export function removeRoot(db: DatabaseHandle, id: number): boolean {
  const result = db.prepare("DELETE FROM scan_roots WHERE id = :id").run({ id });
  return result.changes > 0;
}
