/**
 * Row -> domain type mapping. This is the only place snake_case columns become camelCase
 * fields: INTEGER 0/1 -> boolean, epoch-ms INTEGER -> EpochMs, `artId` comes from
 * `track_view` (already `coalesce(t.art_id, albums.art_id)`).
 */
import type { AlbumSummary } from "../../shared/types/album";
import type { ArtistSummary } from "../../shared/types/artist";
import type { Codec } from "../../shared/types/common";
import type { ScanRoot } from "../../shared/types/scan";
import type { Track } from "../../shared/types/track";

export interface TrackRow {
  id: number;
  title: string;
  title_sort: string;
  artist_id: number | null;
  artist_name: string;
  album_id: number | null;
  album_title: string;
  album_artist_name: string | null;
  track_no: number | null;
  disc_no: number | null;
  year: number | null;
  duration_ms: number;
  codec: string;
  bitrate_kbps: number | null;
  sample_rate: number | null;
  channels: number | null;
  bit_depth: number | null;
  is_lossless: number;
  gain_track_db: number | null;
  gain_album_db: number | null;
  art_id: number | null;
  added_at: number;
  play_count: number;
  last_played_at: number | null;
  missing: number;
}

export interface AlbumRow {
  id: number;
  title: string;
  album_artist_id: number | null;
  album_artist_name: string | null;
  year: number | null;
  art_id: number | null;
  track_count: number;
  duration_ms: number;
}

export interface ArtistRow {
  id: number;
  name: string;
  sort_name: string;
  album_count: number;
  track_count: number;
}

export interface ScanRootRow {
  id: number;
  path: string;
  added_at: number;
  track_count: number;
}

export interface ArtRow {
  id: number;
  hash: string;
  mime: string;
  width: number;
  height: number;
  byte_size: number;
  rel_path: string;
  created_at: number;
}

export interface MetaRow {
  key: string;
  value: string;
}

/** SQLite booleans are 0/1 integers. */
export function toBoolean(value: number | null | undefined): boolean {
  return value === 1 || Number(value) === 1;
}

/** Anything that is not a known codec string maps to `other` so the UI never sees junk. */
const KNOWN_CODECS: ReadonlySet<string> = new Set<Codec>([
  "flac",
  "mp3",
  "ogg",
  "opus",
  "wav",
  "m4a",
  "aac",
  "other",
]);

export function toCodec(value: string | null | undefined): Codec {
  if (value && KNOWN_CODECS.has(value)) return value as Codec;
  return "other";
}

function nullableNumber(value: number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export function mapTrackRow(row: TrackRow): Track {
  return {
    id: row.id,
    title: row.title,
    artistId: nullableNumber(row.artist_id),
    artistName: row.artist_name ?? "",
    albumId: nullableNumber(row.album_id),
    albumTitle: row.album_title ?? "",
    albumArtistName: row.album_artist_name ?? null,
    trackNo: nullableNumber(row.track_no),
    discNo: nullableNumber(row.disc_no),
    year: nullableNumber(row.year),
    durationMs: Number(row.duration_ms ?? 0),
    codec: toCodec(row.codec),
    bitrateKbps: nullableNumber(row.bitrate_kbps),
    sampleRate: nullableNumber(row.sample_rate),
    channels: nullableNumber(row.channels),
    bitDepth: nullableNumber(row.bit_depth),
    isLossless: toBoolean(row.is_lossless),
    gainTrackDb: nullableNumber(row.gain_track_db),
    gainAlbumDb: nullableNumber(row.gain_album_db),
    artId: nullableNumber(row.art_id),
    addedAt: Number(row.added_at),
    playCount: Number(row.play_count ?? 0),
    lastPlayedAt: nullableNumber(row.last_played_at),
    missing: toBoolean(row.missing),
  };
}

export function mapAlbumRow(row: AlbumRow): AlbumSummary {
  return {
    id: row.id,
    title: row.title,
    albumArtistId: nullableNumber(row.album_artist_id),
    albumArtistName: row.album_artist_name ?? null,
    year: nullableNumber(row.year),
    artId: nullableNumber(row.art_id),
    trackCount: Number(row.track_count ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
  };
}

export function mapArtistRow(row: ArtistRow): ArtistSummary {
  return {
    id: row.id,
    name: row.name,
    sortName: row.sort_name,
    albumCount: Number(row.album_count ?? 0),
    trackCount: Number(row.track_count ?? 0),
  };
}

export function mapScanRootRow(row: ScanRootRow): ScanRoot {
  return {
    id: row.id,
    path: row.path,
    addedAt: Number(row.added_at),
    trackCount: Number(row.track_count ?? 0),
  };
}
