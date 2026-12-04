/**
 * Album list/detail queries.
 * Album art is promoted at scan time, so the list reads `albums.art_id` directly.
 */
import type { AlbumDetail, AlbumPage, AlbumQuery, AlbumSummary } from "../../../shared/types/album";
import type { DatabaseHandle } from "../open";
import { mapAlbumRow, type AlbumRow } from "../mappers";
import { clampLimit, clampOffset } from "./limits";
import { queryAlbumTracks } from "./tracks";

const ALBUM_AGGREGATE_SELECT = `
  SELECT al.id, al.title, al.album_artist_id, ar.name AS album_artist_name, al.year, al.art_id,
         count(t.id) AS track_count, coalesce(sum(t.duration_ms), 0) AS duration_ms
  FROM albums AS al
  LEFT JOIN artists AS ar ON ar.id = al.album_artist_id
  LEFT JOIN tracks AS t ON t.album_id = al.id AND t.missing = 0`;

interface AlbumFilter {
  where: string;
  params: Record<string, import("../open").DbValue>;
}

function buildAlbumFilter(artistId: number | undefined): AlbumFilter {
  if (artistId === undefined) return { where: "", params: {} };
  // "Albums by this artist": credited as album artist, or any non-missing track credited
  // to the artist.
  return {
    where: `WHERE al.album_artist_id = :artistId
      OR EXISTS (SELECT 1 FROM tracks AS tx
                 WHERE tx.album_id = al.id AND tx.artist_id = :artistId AND tx.missing = 0)`,
    params: { artistId },
  };
}

type AlbumSortExpression = (direction: "ASC" | "DESC") => string;

const ALBUM_SORT: Readonly<Record<"title" | "artist" | "year" | "addedAt", AlbumSortExpression>> = {
  title: (dir) => `al.title_folded ${dir}`,
  artist: (dir) => `coalesce(ar.name COLLATE NOCASE, '') ${dir}`,
  // Unknown year last in both directions.
  year: (dir) => `al.year IS NULL ASC, al.year ${dir}`,
  addedAt: (dir) => `coalesce(max(t.added_at), al.created_at) ${dir}`,
};

function resolveAlbumOrderBy(sort: AlbumQuery["sort"] | undefined): string {
  const field =
    sort && (sort.field === "title" || sort.field === "artist" || sort.field === "year" || sort.field === "addedAt")
      ? sort.field
      : "title";
  const dir = sort?.dir === "desc" ? "DESC" : "ASC";
  return `${ALBUM_SORT[field](dir)}, al.id ASC`;
}

function countAlbums(db: DatabaseHandle, filter: AlbumFilter): number {
  const row = db
    .prepare<{ total: number }>(
      `SELECT count(*) AS total FROM (
         SELECT al.id
         FROM albums AS al
         LEFT JOIN tracks AS t ON t.album_id = al.id AND t.missing = 0
         ${filter.where} GROUP BY al.id HAVING count(t.id) > 0)`,
    )
    .get(filter.params);
  return Number(row?.total ?? 0);
}

/** Paginated album grid, ordered by the allowlisted sort field. */
export function listAlbums(db: DatabaseHandle, query: AlbumQuery): AlbumPage {
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const filter = buildAlbumFilter(query?.artistId);
  const total = countAlbums(db, filter);
  if (limit === 0 || total === 0) return { items: [], total, offset, limit };
  const orderBy = resolveAlbumOrderBy(query?.sort);
  const rows = db
    .prepare<AlbumRow>(
      `${ALBUM_AGGREGATE_SELECT} ${filter.where} GROUP BY al.id HAVING count(t.id) > 0
       ORDER BY ${orderBy} LIMIT :limit OFFSET :offset`,
    )
    .all({ ...filter.params, limit, offset });
  return { items: rows.map(mapAlbumRow), total, offset, limit };
}

/** Albums for the artist detail view: year then title, never paginated. */
export function listAlbumsForArtist(db: DatabaseHandle, artistId: number): AlbumSummary[] {
  const filter = buildAlbumFilter(artistId);
  const rows = db
    .prepare<AlbumRow>(
      `${ALBUM_AGGREGATE_SELECT} ${filter.where} GROUP BY al.id HAVING count(t.id) > 0
       ORDER BY al.year IS NULL ASC, al.year ASC, al.title_folded ASC, al.id ASC`,
    )
    .all(filter.params);
  return rows.map(mapAlbumRow);
}

/** Album detail: the summary plus its tracks in disc/track order. */
export function getAlbum(db: DatabaseHandle, id: number): AlbumDetail | null {
  const row = db
    .prepare<AlbumRow>(`${ALBUM_AGGREGATE_SELECT} WHERE al.id = :id GROUP BY al.id HAVING count(t.id) > 0`)
    .get({ id });
  if (!row) return null;
  return { ...mapAlbumRow(row), tracks: queryAlbumTracks(db, id) };
}
