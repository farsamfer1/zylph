/**
 * Album domain types.
 */
import type { Id, Page, SortDirection } from "./common";
import type { Track } from "./track";

export interface AlbumSummary {
  id: Id;
  title: string;
  albumArtistId: Id | null;
  albumArtistName: string | null;
  year: number | null;
  artId: Id | null;
  trackCount: number;
  durationMs: number;
}

export interface AlbumDetail extends AlbumSummary {
  tracks: Track[];
}

export type AlbumSortField = "title" | "artist" | "year" | "addedAt";

export interface AlbumQuery {
  artistId?: Id;
  sort?: { field: AlbumSortField; dir: SortDirection };
  offset: number;
  limit: number;
}

export type AlbumPage = Page<AlbumSummary>;
