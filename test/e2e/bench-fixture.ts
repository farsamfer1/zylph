import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Loaded through createRequire like src/main/db/open.ts: the native driver is a runtime
// dependency, not a typed one, and the app ships no @types for it.
// Playwright transpiles specs to CommonJS; anchor the require to this file.
const require = createRequire(__filename);
interface BenchStatement {
  run(...values: unknown[]): unknown;
}
interface BenchDatabase {
  pragma(sql: string): unknown;
  exec(sql: string): void;
  prepare(sql: string): BenchStatement;
  transaction<T>(run: () => T): () => T;
  close(): void;
}
const Database = require("better-sqlite3") as new (path: string) => BenchDatabase;

/**
 * Builds the app's real database offline with `trackCount` rows, so UI performance can be
 * measured against exactly the index shape the scanner produces (schema.sql verbatim,
 * including the FTS triggers and the track_view). Used by ui-perf.spec.ts only.
 */

const fold = (value: string): string => value.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "");

export interface BenchLibrary {
  databasePath: string;
  trackCount: number;
}

export function createBenchLibrary(userDataDir: string, trackCount = 10_000): BenchLibrary {
  mkdirSync(userDataDir, { recursive: true });
  const databasePath = join(userDataDir, "zylph.db");
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.exec(readFileSync(join(process.cwd(), "src/main/db/schema.sql"), "utf8"));
  // Migrations are forward-only from version 0; schema.sql *is* version 1.
  db.pragma("user_version = 1");

  const now = 1_760_000_000_000;
  const artistCount = 120;
  const albumCount = 900;
  const genres = ["Nocturne", "Drift", "Harbour", "Vellum", "Cinder", "Mosaic"];

  db.transaction(() => {
    db.prepare("INSERT INTO scan_roots(path, added_at) VALUES (?, ?)").run("/bench/library", now);
    const insertArtist = db.prepare(
      "INSERT INTO artists(name, name_folded, sort_name, created_at) VALUES (?, ?, ?, ?)",
    );
    for (let index = 0; index < artistCount; index += 1) {
      const name = `Bench Artist ${String(index).padStart(3, "0")}`;
      insertArtist.run(name, fold(name), name, now);
    }
    const insertAlbum = db.prepare(
      "INSERT INTO albums(title, title_folded, album_artist_id, year, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    for (let index = 0; index < albumCount; index += 1) {
      const title = `Bench Album ${String(index).padStart(4, "0")}`;
      insertAlbum.run(title, fold(title), (index % artistCount) + 1, 2000 + (index % 24), now);
    }
    const insertTrack = db.prepare(
      `INSERT INTO tracks(
         root_id, path, file_size, file_mtime, last_seen_scan, title, title_sort,
         artist_id, artist_name, album_id, album_title, album_artist_name, track_no, disc_no, year,
         duration_ms, codec, bitrate_kbps, sample_rate, channels, bit_depth, is_lossless,
         gain_track_db, gain_album_db, art_id, added_at, updated_at, play_count, last_played_at, missing)
       VALUES (1, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'flac', 900, 44100, 2, 16, 1,
         NULL, NULL, NULL, ?, ?, ?, NULL, 0)`,
    );
    for (let index = 0; index < trackCount; index += 1) {
      const albumIndex = index % albumCount;
      const artistIndex = albumIndex % artistCount;
      const title = `Bench Track ${String(index).padStart(5, "0")}`;
      const genre = genres[index % genres.length] ?? "Drift";
      insertTrack.run(
        `/bench/library/${String(albumIndex).padStart(4, "0")}/${String(index).padStart(5, "0")}.flac`,
        10_000_000 + index,
        now + index * 1_000,
        `${title} ${genre}`,
        title,
        artistIndex + 1,
        `Bench Artist ${String(artistIndex).padStart(3, "0")}`,
        albumIndex + 1,
        `Bench Album ${String(albumIndex).padStart(4, "0")}`,
        `Bench Artist ${String(artistIndex).padStart(3, "0")}`,
        (index % 12) + 1,
        2000 + (albumIndex % 24),
        180_000 + (index % 120) * 1_000,
        now + index,
        now + index,
        0,
      );
    }
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '1'), ('last_scan_generation', '1')").run();
  })();

  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  return { databasePath, trackCount };
}
