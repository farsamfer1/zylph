import type { Id } from "./common";
import type { Track } from "./track";

/**
 * The Loved list. Favourites are user intent, not
 * index data — they survive a track going missing and disappear only with the track row.
 */

export interface FavoriteToggleResult {
  trackId: Id;
  favorite: boolean;
  /** Total favourites after the toggle, so the rail count never needs a second call. */
  favoriteCount: number;
}

export interface FavoriteStateResult {
  trackId: Id;
  favorite: boolean;
}

export interface FavoriteQuery {
  offset?: number;
  limit?: number;
}

export interface FavoritePage {
  items: Track[];
  total: number;
  offset: number;
  limit: number;
}
