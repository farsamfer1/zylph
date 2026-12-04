/**
 * Artist domain types.
 */
import type { Id, Page } from "./common";
import type { AlbumSummary } from "./album";

export interface ArtistSummary {
  id: Id;
  name: string;
  sortName: string;
  albumCount: number;
  trackCount: number;
}

export interface ArtistDetail extends ArtistSummary {
  albums: AlbumSummary[];
}

export interface ArtistQuery {
  offset: number;
  limit: number;
}

export type ArtistPage = Page<ArtistSummary>;
