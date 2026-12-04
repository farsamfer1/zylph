import type { Id } from "../../../shared/types/common";
import type { FavoritePage, FavoriteQuery, FavoriteToggleResult } from "../../../shared/types/favorite";
import { mapTrackRow, type TrackRow } from "../mappers";
import type { DatabaseHandle } from "../open";
import { clampLimit, clampOffset } from "./limits";

/**
 * Loved-list queries (migration v2). Everything here is one transaction per mutation and
 * reads go through `track_view`, so a loved track that is currently missing simply does not
 * appear in the list until it comes back.
 */

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

export function countFavorites(db: DatabaseHandle): number {
  const row = db.prepare<{ total: number }>("SELECT count(*) AS total FROM favorites").get();
  return Number(row?.total ?? 0);
}

export function isFavorite(db: DatabaseHandle, trackId: Id): boolean {
  if (!isId(trackId)) return false;
  const row = db
    .prepare<{ found: number }>("SELECT 1 AS found FROM favorites WHERE track_id = :trackId")
    .get({ trackId });
  return row !== undefined;
}

/** Adds or removes one track; returns null when the track is not in the index at all. */
export function toggleFavorite(
  db: DatabaseHandle,
  trackId: Id,
  now: number = Date.now(),
): FavoriteToggleResult | null {
  if (!isId(trackId)) throw new RangeError("toggleFavorite requires a positive track id");
  return db.transaction((): FavoriteToggleResult | null => {
    const exists = db
      .prepare<{ id: number }>("SELECT id FROM tracks WHERE id = :trackId")
      .get({ trackId });
    if (exists === undefined) return null;
    if (isFavorite(db, trackId)) {
      db.prepare("DELETE FROM favorites WHERE track_id = :trackId").run({ trackId });
      return { trackId, favorite: false, favoriteCount: countFavorites(db) };
    }
    db.prepare("INSERT INTO favorites(track_id, created_at) VALUES (:trackId, :now)").run({
      trackId,
      now,
    });
    return { trackId, favorite: true, favoriteCount: countFavorites(db) };
  });
}

/** Loved tracks, newest love first; missing tracks are excluded like every hot list. */
export function listFavoriteTracks(db: DatabaseHandle, query: FavoriteQuery = {}): FavoritePage {
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const total = countFavorites(db);
  if (limit === 0 || total === 0) return { items: [], total, offset, limit };
  const rows = db
    .prepare<TrackRow>(
      `SELECT v.* FROM favorites AS f
       JOIN track_view AS v ON v.id = f.track_id
       WHERE v.missing = 0
       ORDER BY f.created_at DESC, v.id ASC
       LIMIT :limit OFFSET :offset`,
    )
    .all({ limit, offset });
  return { items: rows.map(mapTrackRow), total, offset, limit };
}
