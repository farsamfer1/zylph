/**
 * Forward-only migrations.
 *
 * Version 0 -> 1 executes `schema.sql` verbatim in a single transaction and sets
 * `PRAGMA user_version = 1`. `schema.sql` is inlined by the bundler (`?raw`), so the
 * built main process does not need the file copied next to the output.
 */
import schemaSql from "./schema.sql?raw";
import type { DatabaseHandle } from "./open";

export const SCHEMA_VERSION = 2;

/**
 * Version 1 -> 2: the Loved list. A favourite is a user decision about a track, so it lives
 * beside the index rather than inside it: deleting the track row cascades, while a track that
 * merely went missing keeps its favourite and comes back loved.
 */
const FAVORITES_SQL = `
CREATE TABLE favorites (
  track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_favorites_created ON favorites(created_at DESC);
`;

export interface MigrationResult {
  from: number;
  to: number;
  applied: boolean;
}

interface UserVersionRow {
  user_version: number;
}

/** Reads `PRAGMA user_version` (0 on a fresh file). */
export function getUserVersion(db: DatabaseHandle): number {
  const row = db.prepare<UserVersionRow>("PRAGMA user_version").get();
  return row?.user_version ?? 0;
}

/** True when the canonical schema has been applied. */
export function isMigrated(db: DatabaseHandle): boolean {
  return getUserVersion(db) >= SCHEMA_VERSION;
}

/**
 * Applies every migration step the file needs. Throws when the file was written by a
 * newer schema (forward-only: we never guess how to downgrade).
 */
export function migrate(db: DatabaseHandle): MigrationResult {
  const from = getUserVersion(db);
  if (from > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${from} is newer than this build supports (${SCHEMA_VERSION})`,
    );
  }
  if (from === SCHEMA_VERSION) return { from, to: from, applied: false };

  db.transaction(() => {
    if (from < 1) {
      db.exec(schemaSql);
      db.exec("PRAGMA user_version = 1");
    }
    if (from < 2) {
      db.exec(FAVORITES_SQL);
      db.exec("PRAGMA user_version = 2");
    }
    // Future migrations: if (from < 3) { ... } — append, never edit earlier steps.
  });

  const to = getUserVersion(db);
  if (to !== SCHEMA_VERSION) {
    throw new Error(`Migration failed: expected schema version ${SCHEMA_VERSION}, got ${to}`);
  }
  return { from, to, applied: true };
}

/** Opens a database and migrates it in one call, the normal app/test path. */
export function openMigrated(db: DatabaseHandle): DatabaseHandle {
  migrate(db);
  return db;
}

/**
 * FTS repair for when the definition changes: rebuilds the external-content
 * index from `tracks` and verifies it. The triggers stay in place; `'rebuild'` writes the
 * FTS table directly and never re-fires them.
 */
export function rebuildFts(db: DatabaseHandle): void {
  db.transaction(() => {
    db.exec("INSERT INTO tracks_fts(tracks_fts) VALUES('rebuild')");
  });
}

/** Throws if the external-content FTS index and the content table disagree. */
export function checkFtsIntegrity(db: DatabaseHandle): void {
  db.exec("INSERT INTO tracks_fts(tracks_fts) VALUES('integrity-check')");
}
