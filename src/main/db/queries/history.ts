import type { EpochMs } from "../../../shared/types/common";
import type {
  MostPlayedRequest,
  PlayHistoryEntryRequest,
  PlayHistoryRecordResult,
  RecentTracksRequest,
} from "../../../shared/types/history";
import type { Track } from "../../../shared/types/track";
import { mapTrackRow, type TrackRow } from "../mappers";
import type { DatabaseHandle } from "../open";
import { clampLimit } from "./limits";

/**
 * Play history writes and the two reads built on them.
 * Every write is one transaction; `play_count` only moves for a real play.
 */

/** A play counts once the track completed or reached this much playback. */
export const PLAY_COUNT_MIN_MS = 30_000;

interface TrackRowWithMeta extends TrackRow {
  play_count: number;
  last_played_at: number | null;
}

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

const isSource = (value: unknown): value is PlayHistoryEntryRequest["source"] =>
  value === "library" ||
  value === "album" ||
  value === "artist" ||
  value === "playlist" ||
  value === "queue" ||
  value === "search";

const clampMs = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

/**
 * Records one finished play session. History is always written when the track exists; the
 * aggregate columns only move for a counted play. Returns the row's new counters, or a
 * `recorded: false` result when the track is gone from the index.
 */
export function recordPlay(
  db: DatabaseHandle,
  entry: PlayHistoryEntryRequest,
  fallbackNow: EpochMs = Date.now(),
): PlayHistoryRecordResult {
  const trackId = entry?.trackId;
  if (!isId(trackId)) {
    throw new RangeError("recordPlay requires a positive track id");
  }
  const playedAt =
    typeof entry.playedAt === "number" && Number.isFinite(entry.playedAt)
      ? Math.round(entry.playedAt)
      : fallbackNow;
  const msPlayed = clampMs(entry.msPlayed);
  const completed = entry.completed === true;
  const countsAsPlay = completed || msPlayed >= PLAY_COUNT_MIN_MS;
  const source = isSource(entry.source) ? entry.source : "library";

  return db.transaction((): PlayHistoryRecordResult => {
    const exists = db.prepare<{ id: number }>("SELECT id FROM tracks WHERE id = :trackId").get({ trackId });
    if (exists === undefined) {
      return { recorded: false, countsAsPlay: false, playCount: 0, lastPlayedAt: null };
    }

    db.prepare(
      `INSERT INTO play_history(track_id, played_at, ms_played, completed, source)
       VALUES (:trackId, :playedAt, :msPlayed, :completed, :source)`,
    ).run({ trackId, playedAt, msPlayed, completed: completed ? 1 : 0, source });

    if (countsAsPlay) {
      db.prepare(
        `UPDATE tracks SET play_count = play_count + 1, last_played_at = :playedAt
         WHERE id = :trackId`,
      ).run({ trackId, playedAt });
    }

    const row = db
      .prepare<{ play_count: number; last_played_at: number | null }>(
        "SELECT play_count, last_played_at FROM tracks WHERE id = :trackId",
      )
      .get({ trackId });
    return {
      recorded: true,
      countsAsPlay,
      playCount: Number(row?.play_count ?? 0),
      lastPlayedAt: row?.last_played_at ?? null,
    };
  });
}

const RECENT_LIMIT = 100;

/** Distinct tracks ordered by their most recent play. */
export function listRecentTracks(db: DatabaseHandle, request: RecentTracksRequest = {}): Track[] {
  const limit = clampLimit(request?.limit, RECENT_LIMIT);
  if (limit === 0) return [];
  const rows = db
    .prepare<TrackRowWithMeta>(
      `SELECT v.* FROM track_view AS v
       JOIN (SELECT track_id, max(played_at) AS last_at FROM play_history GROUP BY track_id) AS r
         ON r.track_id = v.id
       WHERE v.missing = 0
       ORDER BY r.last_at DESC, v.id ASC
       LIMIT :limit`,
    )
    .all({ limit });
  return rows.map(mapTrackRow);
}

/** Tracks with counted plays, most played first; optional `sinceDays` window. */
export function listMostPlayedTracks(db: DatabaseHandle, request: MostPlayedRequest = {}): Track[] {
  const limit = clampLimit(request?.limit, RECENT_LIMIT);
  if (limit === 0) return [];
  const sinceDays =
    typeof request?.sinceDays === "number" && Number.isFinite(request.sinceDays) && request.sinceDays > 0
      ? Math.floor(request.sinceDays)
      : null;
  const since = sinceDays === null ? null : Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const rows = db
    .prepare<TrackRowWithMeta>(
      `SELECT v.* FROM track_view AS v
       WHERE v.play_count > 0 AND v.missing = 0
         AND (:since IS NULL OR v.last_played_at >= :since)
       ORDER BY v.play_count DESC, v.last_played_at DESC, v.id ASC
       LIMIT :limit`,
    )
    .all({ limit, since });
  return rows.map(mapTrackRow);
}
