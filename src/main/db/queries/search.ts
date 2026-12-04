/**
 * FTS5 search: track page with bm25 ranking plus folded-title/name prefix matches for
 * albums and artists.
 */
import type { SearchQuery, SearchResults } from "../../../shared/types/search";
import {
  buildFtsQuery,
  FTS_WEIGHTS,
  foldedPrefixBounds,
  foldText,
  SEARCH_GROUP_LIMIT,
  SEARCH_TRACK_LIMIT_DEFAULT,
  SEARCH_TRACK_LIMIT_MAX,
} from "../fts";
import { mapAlbumRow, mapArtistRow, mapTrackRow, type AlbumRow, type ArtistRow, type TrackRow } from "../mappers";
import type { DatabaseHandle } from "../open";
import { clampLimit } from "./limits";

interface RankedTrackRow extends TrackRow {
  rank: number;
}

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return SEARCH_TRACK_LIMIT_DEFAULT;
  return Math.min(clampLimit(limit, SEARCH_TRACK_LIMIT_DEFAULT), SEARCH_TRACK_LIMIT_MAX);
}

const ALBUM_PREFIX_SELECT = `
  SELECT al.id, al.title, al.album_artist_id, ar.name AS album_artist_name, al.year, al.art_id,
         count(t.id) AS track_count, coalesce(sum(t.duration_ms), 0) AS duration_ms
  FROM albums AS al
  LEFT JOIN artists AS ar ON ar.id = al.album_artist_id
  LEFT JOIN tracks AS t ON t.album_id = al.id AND t.missing = 0
  WHERE al.title_folded >= :lower AND al.title_folded < :upper
  GROUP BY al.id
  ORDER BY al.title_folded ASC, al.id ASC
  LIMIT :limit`;

const ARTIST_PREFIX_SELECT = `
  SELECT ar.id, ar.name, ar.sort_name,
         count(DISTINCT t.album_id) AS album_count,
         count(t.id) AS track_count
  FROM artists AS ar
  LEFT JOIN tracks AS t ON t.artist_id = ar.id AND t.missing = 0
  WHERE ar.name_folded >= :lower AND ar.name_folded < :upper
  GROUP BY ar.id
  ORDER BY ar.name_folded ASC, ar.id ASC
  LIMIT :limit`;

const RANKED_TRACKS_SELECT = `
  SELECT v.*, bm25(tracks_fts, ${FTS_WEIGHTS.join(", ")}) AS rank
  FROM tracks_fts
  JOIN track_view AS v ON v.id = tracks_fts.rowid
  WHERE tracks_fts MATCH :match AND v.missing = 0
  ORDER BY rank ASC, v.title_sort ASC, v.id ASC
  LIMIT :limit`;

/**
 * One search round-trip. `limit` is the FTS track limit ([1, 200], default 50); albums and
 * artists are capped at 8 each. `tookMs` is measured around the whole set of queries.
 */
export function searchLibrary(db: DatabaseHandle, query: SearchQuery): SearchResults {
  const startedAt = performance.now();
  const empty: SearchResults = { tracks: [], albums: [], artists: [], tookMs: 0, truncated: false };
  const text = typeof query?.text === "string" ? query.text.trim() : "";
  const match = buildFtsQuery(text);
  if (match === null) return empty;

  const limit = clampSearchLimit(query?.limit);
  const rankedRows = db
    .prepare<RankedTrackRow>(RANKED_TRACKS_SELECT)
    .all({ match, limit: limit + 1 });
  const truncated = rankedRows.length > limit;
  const tracks = rankedRows.slice(0, limit).map(mapTrackRow);

  const { lower, upper } = foldedPrefixBounds(foldText(text));
  const albumRows = db
    .prepare<AlbumRow>(ALBUM_PREFIX_SELECT)
    .all({ lower, upper, limit: SEARCH_GROUP_LIMIT });
  const artistRows = db
    .prepare<ArtistRow>(ARTIST_PREFIX_SELECT)
    .all({ lower, upper, limit: SEARCH_GROUP_LIMIT });

  return {
    tracks,
    albums: albumRows.map(mapAlbumRow),
    artists: artistRows.map(mapArtistRow),
    tookMs: Math.round((performance.now() - startedAt) * 100) / 100,
    truncated,
  };
}
