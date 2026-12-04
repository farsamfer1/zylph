/**
 * Write side of the scan pipeline: artist/album/track upserts plus art row helpers.
 * The pipeline calls these inside batched transactions (250 tracks per transaction);
 * nothing here opens its own transaction.
 */
import type { Codec } from "../../../shared/types/common";
import { foldText, sortTitle } from "../fts";
import type { ArtRow } from "../mappers";
import type { DatabaseHandle } from "../open";

/** One parsed, normalised file ready to be written. */
export interface ScannedTrackRecord {
  rootId: number;
  path: string;
  fileSize: number;
  fileMtime: number;
  title: string;
  titleSort: string;
  artistName: string;
  albumTitle: string;
  albumArtistName: string | null;
  trackNo: number | null;
  discNo: number | null;
  year: number | null;
  durationMs: number;
  codec: Codec;
  bitrateKbps: number | null;
  sampleRate: number | null;
  channels: number | null;
  bitDepth: number | null;
  isLossless: boolean;
  gainTrackDb: number | null;
  gainAlbumDb: number | null;
  /** Id already inserted by the main process (art cache), or null. */
  artId: number | null;
  /** Content hash of the embedded art, used for the album-vs-track art rule. */
  artHash: string | null;
}

/** Art row input produced by the main-process art cache. */
export interface NewArtRow {
  hash: string;
  mime: string;
  width: number;
  height: number;
  byteSize: number;
  relPath: string;
  createdAt: number;
}

export interface ArtLookup {
  id: number;
  hash: string;
  rel_path: string;
}

const TRACK_UPSERT_SQL = `
INSERT INTO tracks (
  root_id, path, file_size, file_mtime, last_seen_scan, title, title_sort,
  artist_id, artist_name, album_id, album_title, album_artist_name,
  track_no, disc_no, year, duration_ms, codec, bitrate_kbps, sample_rate, channels, bit_depth,
  is_lossless, gain_track_db, gain_album_db, art_id, added_at, updated_at, play_count, missing
) VALUES (
  :rootId, :path, :fileSize, :fileMtime, :scanId, :title, :titleSort,
  :artistId, :artistName, :albumId, :albumTitle, :albumArtistName,
  :trackNo, :discNo, :year, :durationMs, :codec, :bitrateKbps, :sampleRate, :channels, :bitDepth,
  :isLossless, :gainTrackDb, :gainAlbumDb, :artId, :now, :now, 0, 0
)
ON CONFLICT(path) DO UPDATE SET
  root_id = excluded.root_id,
  file_size = excluded.file_size,
  file_mtime = excluded.file_mtime,
  last_seen_scan = excluded.last_seen_scan,
  title = excluded.title,
  title_sort = excluded.title_sort,
  artist_id = excluded.artist_id,
  artist_name = excluded.artist_name,
  album_id = excluded.album_id,
  album_title = excluded.album_title,
  album_artist_name = excluded.album_artist_name,
  track_no = excluded.track_no,
  disc_no = excluded.disc_no,
  year = excluded.year,
  duration_ms = excluded.duration_ms,
  codec = excluded.codec,
  bitrate_kbps = excluded.bitrate_kbps,
  sample_rate = excluded.sample_rate,
  channels = excluded.channels,
  bit_depth = excluded.bit_depth,
  is_lossless = excluded.is_lossless,
  gain_track_db = excluded.gain_track_db,
  gain_album_db = excluded.gain_album_db,
  art_id = excluded.art_id,
  updated_at = excluded.updated_at,
  missing = 0`;

function albumKey(titleFolded: string, albumArtistId: number | null): string {
  return `${titleFolded}\u0000${albumArtistId ?? 0}`;
}

/**
 * Prepared-statement bundle for one scan. Instances are single-use per scan so the
 * artist/album id caches cannot go stale across scans.
 */
export class ScanWriter {
  private readonly artistIds = new Map<string, number>();
  private readonly albumIds = new Map<string, number>();
  /** albumId -> current art hash, `null` when the album has no art yet. */
  private readonly albumArtHash = new Map<number, string | null>();
  private readonly artistByNameFolded: ReturnType<DatabaseHandle["prepare"]>;
  private readonly insertArtist: ReturnType<DatabaseHandle["prepare"]>;
  private readonly selectAlbum: ReturnType<DatabaseHandle["prepare"]>;
  private readonly insertAlbum: ReturnType<DatabaseHandle["prepare"]>;
  private readonly upsertTrack: ReturnType<DatabaseHandle["prepare"]>;
  private readonly promoteAlbumArt: ReturnType<DatabaseHandle["prepare"]>;

  constructor(private readonly db: DatabaseHandle) {
    this.artistByNameFolded = db.prepare<{ id: number }>(
      "SELECT id FROM artists WHERE name_folded = :nameFolded",
    );
    this.insertArtist = db.prepare<{ id: number }>(
      `INSERT INTO artists(name, name_folded, sort_name, created_at)
       VALUES (:name, :nameFolded, :sortName, :now)
       ON CONFLICT(name_folded) DO UPDATE SET name = excluded.name WHERE artists.name <> excluded.name
       RETURNING id`,
    );
    this.selectAlbum = db.prepare<{ id: number }>(
      "SELECT id FROM albums WHERE title_folded = :titleFolded AND coalesce(album_artist_id, 0) = coalesce(:albumArtistId, 0)",
    );
    this.insertAlbum = db.prepare<{ id: number }>(
      `INSERT INTO albums(title, title_folded, album_artist_id, year, art_id, created_at)
       VALUES (:title, :titleFolded, :albumArtistId, :year, NULL, :now)
       ON CONFLICT(title_folded, coalesce(album_artist_id, 0))
       DO UPDATE SET title = excluded.title WHERE albums.title <> excluded.title
       RETURNING id`,
    );
    this.upsertTrack = db.prepare(TRACK_UPSERT_SQL);
    this.promoteAlbumArt = db.prepare(
      "UPDATE albums SET art_id = :artId WHERE id = :albumId AND art_id IS NULL",
    );
  }

  /** Resolves (and creates) the artist row for a display name; empty names are uncredited. */
  private resolveArtistId(name: string, now: number): number | null {
    if (name.length === 0) return null;
    const folded = foldText(name);
    if (folded.length === 0) return null;
    const cached = this.artistIds.get(folded);
    if (cached !== undefined) return cached;
    const existing = this.artistByNameFolded.get({ nameFolded: folded }) as { id: number } | undefined;
    if (existing) {
      this.artistIds.set(folded, existing.id);
      return existing.id;
    }
    const inserted = this.insertArtist.get({
      name,
      nameFolded: folded,
      sortName: sortTitle(name),
      now,
    }) as { id: number } | undefined;
    let id: number;
    if (inserted) {
      id = inserted.id;
    } else {
      // Conflict target matched but the WHERE clause skipped the update -> no row returned.
      const again = this.artistByNameFolded.get({ nameFolded: folded }) as { id: number } | undefined;
      if (!again) throw new Error(`artist upsert returned no row for ${folded}`);
      id = again.id;
    }
    this.artistIds.set(folded, id);
    return id;
  }

  /** Resolves (and creates) the album row keyed by (title_folded, coalesce(album_artist_id, 0)). */
  private resolveAlbumId(
    title: string,
    albumArtistId: number | null,
    year: number | null,
    now: number,
  ): number | null {
    if (title.length === 0) return null;
    const folded = foldText(title);
    if (folded.length === 0) return null;
    const key = albumKey(folded, albumArtistId);
    const cached = this.albumIds.get(key);
    if (cached !== undefined) return cached;
    const existing = this.selectAlbum.get({ titleFolded: folded, albumArtistId }) as
      | { id: number }
      | undefined;
    if (existing) {
      this.albumIds.set(key, existing.id);
      return existing.id;
    }
    const inserted = this.insertAlbum.get({
      title,
      titleFolded: folded,
      albumArtistId,
      year,
      now,
    }) as { id: number } | undefined;
    let id: number;
    if (inserted) {
      id = inserted.id;
    } else {
      const again = this.selectAlbum.get({ titleFolded: folded, albumArtistId }) as
        | { id: number }
        | undefined;
      if (!again) throw new Error(`album upsert returned no row for ${folded}`);
      id = again.id;
    }
    this.albumIds.set(key, id);
    return id;
  }

  /**
   * Album art rule: promote a track's embedded art to the album when the album
   * has none; a track keeps its own `art_id` only when its art differs from the album's.
   */
  private resolveTrackArtId(albumId: number | null, artId: number | null, artHash: string | null): number | null {
    if (artId === null || artHash === null) return null;
    if (albumId === null) return artId;
    let albumHash = this.albumArtHash.get(albumId);
    if (albumHash === undefined) {
      const row = this.db
        .prepare<{ hash: string }>(
          "SELECT a.hash FROM albums AS al JOIN art AS a ON a.id = al.art_id WHERE al.id = :albumId",
        )
        .get({ albumId });
      albumHash = row?.hash ?? null;
      if (albumHash === null) {
        this.promoteAlbumArt.run({ artId, albumId });
        albumHash = artHash;
      }
      this.albumArtHash.set(albumId, albumHash);
    }
    return albumHash === artHash ? null : artId;
  }

  /** Inserts or updates one track. Must be called inside a transaction. */
  writeTrack(track: ScannedTrackRecord, scanId: number, now: number): void {
    const artistId = this.resolveArtistId(track.artistName, now);
    const albumArtistName = track.albumArtistName ?? (track.artistName.length > 0 ? track.artistName : null);
    const albumArtistId = albumArtistName ? this.resolveArtistId(albumArtistName, now) : null;
    const albumId = this.resolveAlbumId(track.albumTitle, albumArtistId, track.year, now);
    const artId = this.resolveTrackArtId(albumId, track.artId, track.artHash);
    this.upsertTrack.run({
      rootId: track.rootId,
      path: track.path,
      fileSize: track.fileSize,
      fileMtime: track.fileMtime,
      scanId,
      title: track.title,
      titleSort: track.titleSort,
      artistId,
      artistName: track.artistName,
      albumId,
      albumTitle: track.albumTitle,
      albumArtistName,
      trackNo: track.trackNo,
      discNo: track.discNo,
      year: track.year,
      durationMs: track.durationMs,
      codec: track.codec,
      bitrateKbps: track.bitrateKbps,
      sampleRate: track.sampleRate,
      channels: track.channels,
      bitDepth: track.bitDepth,
      isLossless: track.isLossless ? 1 : 0,
      gainTrackDb: track.gainTrackDb,
      gainAlbumDb: track.gainAlbumDb,
      artId,
      now,
    });
  }
}

export function findArtByHash(db: DatabaseHandle, hash: string): ArtLookup | null {
  const row = db
    .prepare<ArtRow>("SELECT * FROM art WHERE hash = :hash")
    .get({ hash }) as ArtRow | undefined;
  if (!row) return null;
  return { id: row.id, hash: row.hash, rel_path: row.rel_path };
}

export function findArtById(db: DatabaseHandle, id: number): ArtLookup | null {
  const row = db.prepare<ArtRow>("SELECT * FROM art WHERE id = :id").get({ id }) as ArtRow | undefined;
  if (!row) return null;
  return { id: row.id, hash: row.hash, rel_path: row.rel_path };
}

/** Idempotent art row insert keyed by content hash. */
export function insertArtRow(db: DatabaseHandle, art: NewArtRow): number {
  db.prepare(
    `INSERT INTO art(hash, mime, width, height, byte_size, rel_path, created_at)
     VALUES (:hash, :mime, :width, :height, :byteSize, :relPath, :createdAt)
     ON CONFLICT(hash) DO NOTHING`,
  ).run({
    hash: art.hash,
    mime: art.mime,
    width: art.width,
    height: art.height,
    byteSize: art.byteSize,
    relPath: art.relPath,
    createdAt: art.createdAt,
  });
  const row = db.prepare<{ id: number }>("SELECT id FROM art WHERE hash = :hash").get({ hash: art.hash });
  if (!row) throw new Error(`art insert returned no row for ${art.hash}`);
  return row.id;
}

/** Deletes art rows not referenced by any track or album; returns the cache paths to unlink. */
export function deleteUnreferencedArtRows(db: DatabaseHandle): string[] {
  const rows = db
    .prepare(
      `DELETE FROM art
       WHERE id NOT IN (SELECT art_id FROM tracks WHERE art_id IS NOT NULL)
         AND id NOT IN (SELECT art_id FROM albums WHERE art_id IS NOT NULL)
       RETURNING rel_path`,
    )
    .all() as Array<{ rel_path: string }>;
  return rows.map((row) => row.rel_path);
}
