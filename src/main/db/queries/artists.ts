/**
 * Artist list/detail queries.
 */
import type { ArtistDetail, ArtistPage, ArtistQuery } from "../../../shared/types/artist";
import type { DatabaseHandle } from "../open";
import { mapArtistRow, type ArtistRow } from "../mappers";
import { listAlbumsForArtist } from "./albums";
import { clampLimit, clampOffset } from "./limits";

const ARTIST_LIST_SELECT = `
  SELECT ar.id, ar.name, ar.sort_name,
         count(DISTINCT t.album_id) AS album_count,
         count(t.id) AS track_count
  FROM artists AS ar
  LEFT JOIN tracks AS t ON t.artist_id = ar.id AND t.missing = 0`;

/** Paginated artist list ordered by sort name. */
export function listArtists(db: DatabaseHandle, query: ArtistQuery): ArtistPage {
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const totalRow = db
    .prepare<{ total: number }>(
      `SELECT count(*) AS total FROM (
         SELECT ar.id FROM artists AS ar
         LEFT JOIN tracks AS t ON t.artist_id = ar.id AND t.missing = 0
         GROUP BY ar.id HAVING count(t.id) > 0)`,
    )
    .get();
  const total = Number(totalRow?.total ?? 0);
  if (limit === 0 || total === 0) return { items: [], total, offset, limit };
  const rows = db
    .prepare<ArtistRow>(
      `${ARTIST_LIST_SELECT} GROUP BY ar.id HAVING count(t.id) > 0
       ORDER BY ar.sort_name COLLATE NOCASE ASC, ar.id ASC LIMIT :limit OFFSET :offset`,
    )
    .all({ limit, offset });
  return { items: rows.map(mapArtistRow), total, offset, limit };
}

/** Artist detail: aggregate counts plus the albums they appear on. */
export function getArtist(db: DatabaseHandle, id: number): ArtistDetail | null {
  const row = db
    .prepare<ArtistRow>(`${ARTIST_LIST_SELECT} WHERE ar.id = :id GROUP BY ar.id HAVING count(t.id) > 0`)
    .get({ id });
  if (!row) return null;
  return { ...mapArtistRow(row), albums: listAlbumsForArtist(db, id) };
}
