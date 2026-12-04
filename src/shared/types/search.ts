/**
 * Search domain types.
 */
import type { AlbumSummary } from "./album";
import type { ArtistSummary } from "./artist";
import type { Track } from "./track";

export interface SearchQuery {
  text: string;
  limit?: number;
}

export interface SearchResults {
  /** FTS track page (limit <= 200, default 50). */
  tracks: Track[];
  /** Folded-title prefix matches, limit 8. */
  albums: AlbumSummary[];
  /** Folded-name prefix matches, limit 8. */
  artists: ArtistSummary[];
  tookMs: number;
  /** True when the track scan stopped early (more matches than `limit`). */
  truncated: boolean;
}
