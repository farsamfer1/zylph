import type { EpochMs, Id } from "./common";

/**
 * Play history.
 *
 * A play is recorded every time a track session ends — completed, skipped, or replaced by
 * another queue. Whether it *counts* toward `play_count` is decided in the data layer:
 * a completed track or one played for at least `PLAY_COUNT_MIN_MS`.
 */

export type PlayHistorySource = "library" | "album" | "artist" | "playlist" | "queue" | "search";

export interface PlayHistoryEntryRequest {
  trackId: Id;
  playedAt: EpochMs;
  msPlayed: number;
  completed: boolean;
  source: PlayHistorySource;
}

export interface RecentTracksRequest {
  limit?: number;
}

export interface MostPlayedRequest {
  limit?: number;
  /** Only count plays from the last N days. */
  sinceDays?: number;
}

export interface PlayHistoryRecordResult {
  /** False when the track is no longer in the index (the play is dropped, never invented). */
  recorded: boolean;
  countsAsPlay: boolean;
  playCount: number;
  lastPlayedAt: EpochMs | null;
}
