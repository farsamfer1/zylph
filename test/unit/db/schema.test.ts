import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkFtsIntegrity, getUserVersion, migrate, rebuildFts, SCHEMA_VERSION } from "../../../src/main/db/migrate";
import { openMemoryDatabase } from "../../../src/main/db/open";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const SCHEMA_PATH = join(PROJECT_ROOT, "src/main/db/schema.sql");

describe("canonical schema", () => {
  it("executes verbatim on a fresh database", () => {
    const db = openMemoryDatabase();
    try {
      db.exec(readFileSync(SCHEMA_PATH, "utf8"));
      expect(db.prepare<{ user_version: number }>("PRAGMA user_version").get()?.user_version).toBe(0);
      expect(
        db.prepare<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value,
      ).toBe("1");
      checkFtsIntegrity(db);
    } finally {
      db.close();
    }
  });

  it("migrate() reaches schema version 1 and is idempotent", () => {
    const db = openMemoryDatabase();
    try {
      expect(getUserVersion(db)).toBe(0);
      const first = migrate(db);
      expect(first).toEqual({ from: 0, to: SCHEMA_VERSION, applied: true });
      expect(getUserVersion(db)).toBe(SCHEMA_VERSION);
      const second = migrate(db);
      expect(second).toEqual({ from: SCHEMA_VERSION, to: SCHEMA_VERSION, applied: false });
    } finally {
      db.close();
    }
  });

  it("creates every table, index, trigger and the track_view", () => {
    const db = openMemoryDatabase();
    try {
      migrate(db);
      const names = new Set(
        db
          .prepare<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
          .all()
          .map((row) => row.name),
      );
      const expected = [
        "meta",
        "scan_roots",
        "artists",
        "art",
        "albums",
        "tracks",
        "playlists",
        "playlist_items",
        "play_history",
        "settings",
        "tracks_fts",
        "tracks_fts_data",
        "tracks_fts_idx",
        "tracks_fts_docsize",
        "tracks_fts_config",
        "idx_albums_identity",
        "idx_tracks_root_scan",
        "idx_tracks_album",
        "idx_tracks_artist",
        "idx_tracks_available_title",
        "idx_tracks_available_artist",
        "idx_tracks_available_album",
        "idx_tracks_available_added",
        "idx_tracks_available_plays",
        "idx_tracks_available_played",
        "idx_tracks_available_duration",
        "idx_playlists_name",
        "idx_playlist_items_order",
        "idx_playlist_items_track",
        "idx_history_played",
        "idx_history_track",
        "tracks_fts",
        "trg_tracks_ai",
        "trg_tracks_ad",
        "trg_tracks_au",
        "trg_artists_name_au",
        "trg_albums_title_au",
        "trg_albums_album_artist_au",
        "track_view",
      ];
      for (const name of expected) expect(names.has(name), `missing ${name}`).toBe(true);
    } finally {
      db.close();
    }
  });

  it("keeps the FTS index consistent after rebuild", () => {
    const db = openMemoryDatabase();
    try {
      migrate(db);
      db.exec("INSERT INTO scan_roots(path, added_at) VALUES ('/music', 1)");
      db.exec(
        `INSERT INTO tracks (root_id, path, file_size, file_mtime, title, title_sort, duration_ms, codec, added_at, updated_at)
         VALUES (1, '/music/a.flac', 1, 1, 'Glass', 'glass', 1000, 'flac', 1, 1)`,
      );
      expect(db.prepare("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'gla*'").all()).toHaveLength(1);
      rebuildFts(db);
      checkFtsIntegrity(db);
      expect(db.prepare("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'gla*'").all()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("refuses a database written by a newer schema", () => {
    const db = openMemoryDatabase();
    try {
      migrate(db);
      db.exec("PRAGMA user_version = 99");
      expect(() => migrate(db)).toThrow(/newer than this build/);
    } finally {
      db.close();
    }
  });
});
