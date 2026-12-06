/**
 * Track list queries: paginated hot path, single track, album detail, play-time mutations
 *. Named parameters only; sort identifiers from an allowlist.
 */
import type { Track, TrackFilter, TrackPage, TrackQuery, TrackSort } from "../../../shared/types/track";
import { mapTrackRow, type TrackRow } from "../mappers";
import type { DatabaseHandle, DbValue } from "../open";
import { clampLimit, clampOffset } from "./limits";

export interface SqlFragment {
  where: string;
  params: Record<string, import("../open").DbValue>;
}

interface SortDefinition {
  expression: (dir: "ASC" | "DESC") => string;
  /** Declared direction of the partial index backing this sort. */
  indexDirection: "ASC" | "DESC";
}

const SORT_EXPRESSIONS: Readonly<Record<TrackSort["field"], SortDefinition>> = {
  title: { expression: (dir) => `v.title_sort ${dir}`, indexDirection: "ASC" },
  artist: { expression: (dir) => `v.artist_name COLLATE NOCASE ${dir}`, indexDirection: "ASC" },
  album: { expression: (dir) => `v.album_title COLLATE NOCASE ${dir}`, indexDirection: "ASC" },
  duration: { expression: (dir) => `v.duration_ms ${dir}`, indexDirection: "ASC" },
  addedAt: { expression: (dir) => `v.added_at ${dir}`, indexDirection: "DESC" },
  playCount: { expression: (dir) => `v.play_count ${dir}`, indexDirection: "DESC" },
  lastPlayedAt: { expression: (dir) => `v.last_played_at ${dir}`, indexDirection: "DESC" },
  trackNo: { expression: (dir) => `v.disc_no ${dir}, v.track_no ${dir}`, indexDirection: "ASC" },
};

const SORT_FIELDS = new Set(Object.keys(SORT_EXPRESSIONS) as TrackSort["field"][]);

/**
 * Resolves the allowlisted ORDER BY clause.
 *
 * The id tiebreak is chosen so the statement stays an index walk instead of a full sort:
 * - ASC-declared partial indexes store `(expr, rowid)` ascending, so a forward scan matches
 *   `expr ASC, id ASC` and a *reverse* scan matches `expr DESC, id DESC` — the tiebreak
 *   follows the sort direction.
 * - DESC-declared partial indexes (`added_at DESC`, `play_count DESC`, `last_played_at DESC`)
 *   store their hot direction first with rowid ascending; their hot query is the DESC sort
 *   with an ASC tiebreak. The opposite direction needs a temp b-tree either way (the doc has
 *   no mirrored index), so it keeps the documented `id ASC` tiebreak.
 *
 * At 10k rows this is the difference between ~2-3 ms and ~11-18 ms per page (see
 * test/unit/library/perf.test.ts).
 */
export function resolveTrackOrderBy(sort: TrackSort | undefined): string {
  const field = sort && SORT_FIELDS.has(sort.field) ? sort.field : "title";
  const dir = sort?.dir === "desc" ? "DESC" : "ASC";
  const definition = SORT_EXPRESSIONS[field];
  const tiebreak = definition.indexDirection === "ASC" && dir === "DESC" ? "DESC" : "ASC";
  return `${definition.expression(dir)}, v.id ${tiebreak}`;
}

/** Builds the allowlisted WHERE clause shared by the page and its count. */
export function buildTrackWhere(filter: TrackFilter | undefined): SqlFragment {
  const conditions: string[] = [];
  const params: Record<string, import("../open").DbValue> = {};

  if (filter?.missing === true) {
    conditions.push("v.missing = 1");
  } else {
    conditions.push("v.missing = 0");
  }
  if (filter?.albumId !== undefined) {
    conditions.push("v.album_id = :albumId");
    params.albumId = filter.albumId;
  }
  if (filter?.artistId !== undefined) {
    conditions.push("v.artist_id = :artistId");
    params.artistId = filter.artistId;
  }
  if (filter?.isLossless !== undefined) {
    conditions.push("v.is_lossless = :isLossless");
    params.isLossless = filter.isLossless ? 1 : 0;
  }
  if (filter?.yearFrom !== undefined) {
    conditions.push("v.year >= :yearFrom");
    params.yearFrom = filter.yearFrom;
  }
  if (filter?.yearTo !== undefined) {
    conditions.push("v.year <= :yearTo");
    params.yearTo = filter.yearTo;
  }
  if (filter?.codec && filter.codec.length > 0) {
    const placeholders = filter.codec.map((codec, index) => {
      const key = `codec${index}`;
      params[key] = codec;
      return `:${key}`;
    });
    conditions.push(`v.codec IN (${placeholders.join(", ")})`);
  }
  return { where: `WHERE ${conditions.join(" AND ")}`, params };
}

/** Total number of rows matching the filter (same allowlisted WHERE as the page query). */
export function countTracks(db: import("../open").DatabaseHandle, filter?: TrackFilter): number {
  const { where, params } = buildTrackWhere(filter);
  const row = db
    .prepare<{ total: number }>(`SELECT count(*) AS total FROM track_view AS v ${where}`)
    .get(params);
  return Number(row?.total ?? 0);
}

/** The hot path: one indexed page of the track list. */
export function queryTracks(db: import("../open").DatabaseHandle, query: TrackQuery): TrackPage {
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const { where, params } = buildTrackWhere(query?.filter);
  const total = countTracks(db, query?.filter);
  if (limit === 0 || total === 0) return { items: [], total, offset, limit };
  const orderBy = resolveTrackOrderBy(query?.sort);
  const rows = db
    .prepare<TrackRow>(
      `SELECT v.* FROM track_view AS v ${where} ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`,
    )
    .all({ ...params, limit, offset });
  return { items: rows.map(mapTrackRow), total, offset, limit };
}

/** One track through `track_view` so `artId` is already album-promoted. */
export function getTrack(db: import("../open").DatabaseHandle, id: number): Track | null {
  const row = db.prepare<TrackRow>("SELECT v.* FROM track_view AS v WHERE v.id = :id").get({ id });
  return row ? mapTrackRow(row) : null;
}

/** Album detail track list: disc/track order, never missing rows. */
export function queryAlbumTracks(db: import("../open").DatabaseHandle, albumId: number): Track[] {
  const rows = db
    .prepare<TrackRow>(
      `SELECT v.* FROM track_view AS v
       WHERE v.album_id = :albumId AND v.missing = 0
       ORDER BY v.disc_no, v.track_no, v.title_sort, v.id`,
    )
    .all({ albumId });
  return rows.map(mapTrackRow);
}

/** Play-time discovery; cleared by the next successful scan of that file. */
export function markTrackMissing(db: import("../open").DatabaseHandle, id: number): boolean {
  const result = db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id AND missing = 0").run({ id });
  return result.changes > 0;
}

/** Total duration/count helpers used by Home stats and album aggregates. */
export function trackCount(db: import("../open").DatabaseHandle, includeMissing = false): number {
  const row = db
    .prepare<{ total: number }>(
      includeMissing ? "SELECT count(*) AS total FROM tracks" : "SELECT count(*) AS total FROM tracks WHERE missing = 0",
    )
    .get();
  return Number(row?.total ?? 0);
}

/**
 * Hard-deletes rows the user explicitly removed from the library. Cascades to playlist items
 * and play history (schema FKs); callers clean up now-orphaned albums/artists/art afterwards.
 * Files on disk are never touched.
 */
export function removeTracks(db: DatabaseHandle, ids: readonly number[]): number {
  const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) return 0;
  // SQLite has a variable limit; delete in chunks so "remove all missing" works for 10k rows.
  let removed = 0;
  for (let start = 0; start < unique.length; start += 400) {
    const chunk = unique.slice(start, start + 400);
    const params: Record<string, DbValue> = {};
    const placeholders = chunk.map((id, index) => {
      params[`id${index}`] = id;
      return `:id${index}`;
    });
    const result = db
      .prepare(`DELETE FROM tracks WHERE id IN (${placeholders.join(", ")})`)
      .run(params);
    removed += Number(result.changes);
  }
  return removed;
}
