/**
 * Track domain types.
 * Row -> Track mapping lives only in `src/main/db/mappers.ts` (via `track_view`).
 */
import type { Codec, EpochMs, Id, Page, SortDirection } from "./common";

export interface Track {
  id: Id;
  title: string;
  artistId: Id | null;
  artistName: string;
  albumId: Id | null;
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
  artId: Id | null;
  addedAt: EpochMs;
  playCount: number;
  lastPlayedAt: EpochMs | null;
  missing: boolean;
}

export type TrackSortField =
  | "title"
  | "artist"
  | "album"
  | "addedAt"
  | "duration"
  | "playCount"
  | "lastPlayedAt"
  | "trackNo";

export interface TrackFilter {
  albumId?: Id;
  artistId?: Id;
  codec?: Codec[];
  isLossless?: boolean;
  yearFrom?: number;
  yearTo?: number;
  /** Only ever true explicitly; the hot lists default to `missing = 0`. */
  missing?: boolean;
}

export interface TrackSort {
  field: TrackSortField;
  dir: SortDirection;
}

export interface TrackQuery {
  filter?: TrackFilter;
  sort?: TrackSort;
  offset: number;
  limit: number;
}

export type TrackPage = Page<Track>;

/** The user explicitly removed these rows from the index (files on disk are untouched). */
export interface TrackRemoveRequest {
  ids: Id[];
}

export interface TrackRemoveResult {
  removed: number;
  albumsRemoved: number;
  artistsRemoved: number;
}
