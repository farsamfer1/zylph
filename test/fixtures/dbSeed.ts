/**
 * Direct-SQL seeding helpers for DB unit tests: insert artists, albums and tracks (and their
 * FTS rows through the real triggers) without going through the scanner.
 */
import type { Codec } from "../../src/shared/types/common";
import { foldText, sortTitle } from "../../src/main/db/fts";
import type { DatabaseHandle } from "../../src/main/db/open";

export interface SeedRootInput {
  path: string;
  addedAt?: number;
}

export function seedRoot(db: DatabaseHandle, input: SeedRootInput): number {
  db.prepare("INSERT INTO scan_roots(path, added_at) VALUES (:path, :addedAt)").run({
    path: input.path,
    addedAt: input.addedAt ?? 1_700_000_000_000,
  });
  const row = db.prepare<{ id: number }>("SELECT id FROM scan_roots WHERE path = :path").get({ path: input.path });
  if (!row) throw new Error("root insert failed");
  return row.id;
}

function upsertArtist(db: DatabaseHandle, name: string, now = 1_700_000_000_000): number {
  const folded = foldText(name);
  db.prepare(
    `INSERT INTO artists(name, name_folded, sort_name, created_at) VALUES (:name, :folded, :sort, :now)
     ON CONFLICT(name_folded) DO NOTHING`,
  ).run({ name, folded, sort: sortTitle(name), now });
  const row = db.prepare<{ id: number }>("SELECT id FROM artists WHERE name_folded = :folded").get({ folded });
  if (!row) throw new Error("artist insert failed");
  return row.id;
}

function upsertAlbum(
  db: DatabaseHandle,
  title: string,
  albumArtistId: number | null,
  year: number | null,
  artId: number | null = null,
  now = 1_700_000_000_000,
): number {
  const folded = foldText(title);
  db.prepare(
    `INSERT INTO albums(title, title_folded, album_artist_id, year, art_id, created_at)
     VALUES (:title, :folded, :albumArtistId, :year, :artId, :now)
     ON CONFLICT(title_folded, coalesce(album_artist_id, 0)) DO NOTHING`,
  ).run({ title, folded, albumArtistId, year, artId, now });
  const row = db
    .prepare<{ id: number }>(
      "SELECT id FROM albums WHERE title_folded = :folded AND coalesce(album_artist_id, 0) = coalesce(:albumArtistId, 0)",
    )
    .get({ folded, albumArtistId });
  if (!row) throw new Error("album insert failed");
  return row.id;
}

export interface SeedTrackInput {
  rootId: number;
  path: string;
  title: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  trackNo?: number | null;
  discNo?: number | null;
  year?: number | null;
  durationMs?: number;
  codec?: Codec;
  bitrateKbps?: number | null;
  sampleRate?: number | null;
  channels?: number | null;
  bitDepth?: number | null;
  isLossless?: boolean;
  gainTrackDb?: number | null;
  gainAlbumDb?: number | null;
  artId?: number | null;
  addedAt?: number;
  playCount?: number;
  lastPlayedAt?: number | null;
  missing?: boolean;
  fileSize?: number;
  fileMtime?: number;
}

/** Inserts one track; returns its id. */
export function seedTrack(db: DatabaseHandle, input: SeedTrackInput): number {
  const now = input.addedAt ?? 1_700_000_000_000;
  const artistName = input.artist ?? "";
  const albumTitle = input.album ?? "";
  const artistId = artistName ? upsertArtist(db, artistName, now) : null;
  const albumArtistName = input.albumArtist ?? (artistName || null);
  const albumArtistId = albumArtistName ? upsertArtist(db, albumArtistName, now) : null;
  const albumId = albumTitle ? upsertAlbum(db, albumTitle, albumArtistId, input.year ?? null, null, now) : null;
  db.prepare(
    `INSERT INTO tracks (
       root_id, path, file_size, file_mtime, last_seen_scan, title, title_sort,
       artist_id, artist_name, album_id, album_title, album_artist_name,
       track_no, disc_no, year, duration_ms, codec, bitrate_kbps, sample_rate, channels, bit_depth,
       is_lossless, gain_track_db, gain_album_db, art_id, added_at, updated_at, play_count, last_played_at, missing
     ) VALUES (
       :rootId, :path, :fileSize, :fileMtime, 1, :title, :titleSort,
       :artistId, :artistName, :albumId, :albumTitle, :albumArtistName,
       :trackNo, :discNo, :year, :durationMs, :codec, :bitrateKbps, :sampleRate, :channels, :bitDepth,
       :isLossless, :gainTrackDb, :gainAlbumDb, :artId, :addedAt, :addedAt, :playCount, :lastPlayedAt, :missing
     )`,
  ).run({
    rootId: input.rootId,
    path: input.path,
    fileSize: input.fileSize ?? 1024,
    fileMtime: input.fileMtime ?? 1_700_000_000_000,
    title: input.title,
    titleSort: sortTitle(input.title),
    artistId,
    artistName,
    albumId,
    albumTitle,
    albumArtistName,
    trackNo: input.trackNo ?? null,
    discNo: input.discNo ?? null,
    year: input.year ?? null,
    durationMs: input.durationMs ?? 180_000,
    codec: input.codec ?? "flac",
    bitrateKbps: input.bitrateKbps ?? 900,
    sampleRate: input.sampleRate ?? 44100,
    channels: input.channels ?? 2,
    bitDepth: input.bitDepth ?? 16,
    isLossless: input.isLossless === false ? 0 : 1,
    gainTrackDb: input.gainTrackDb ?? null,
    gainAlbumDb: input.gainAlbumDb ?? null,
    artId: input.artId ?? null,
    addedAt: now,
    playCount: input.playCount ?? 0,
    lastPlayedAt: input.lastPlayedAt ?? null,
    missing: input.missing ? 1 : 0,
  });
  const row = db.prepare<{ id: number }>("SELECT id FROM tracks WHERE path = :path").get({ path: input.path });
  if (!row) throw new Error("track insert failed");
  if (input.artId && albumId) {
    db.prepare("UPDATE albums SET art_id = :artId WHERE id = :albumId AND art_id IS NULL").run({
      artId: input.artId,
      albumId,
    });
  }
  return row.id;
}

/** Inserts one art row; returns its id. */
export function seedArt(
  db: DatabaseHandle,
  input: { hash: string; rawPath: string; width?: number; height?: number; byteSize?: number; mime?: string },
): number {
  db.prepare(
    `INSERT INTO art(hash, mime, width, height, byte_size, rel_path, created_at)
     VALUES (:hash, :mime, :width, :height, :byteSize, :relPath, :now)
     ON CONFLICT(hash) DO NOTHING`,
  ).run({
    hash: input.hash,
    mime: input.mime ?? "image/jpeg",
    width: input.width ?? 640,
    height: input.height ?? 640,
    byteSize: input.byteSize ?? 4096,
    relPath: input.rawPath,
    now: 1_700_000_000_000,
  });
  const row = db.prepare<{ id: number }>("SELECT id FROM art WHERE hash = :hash").get({ hash: input.hash });
  if (!row) throw new Error("art insert failed");
  return row.id;
}
