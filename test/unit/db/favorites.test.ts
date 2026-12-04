import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate, getUserVersion, SCHEMA_VERSION } from "../../../src/main/db/migrate";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import {
  countFavorites,
  isFavorite,
  listFavoriteTracks,
  toggleFavorite,
} from "../../../src/main/db/queries/favorites";
import { getLibraryStats } from "../../../src/main/db/queries/stats";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";

/**
 * Loved list (migration v2): a toggle that round-trips, a list that ignores missing tracks,
 * and a count that the rail can trust.
 */

const T0 = 1_700_000_000_000;

describe("favorites", () => {
  let db: DatabaseHandle;
  let rootId: number;
  let first: number;
  let second: number;

  beforeEach(() => {
    db = openMemoryDatabase();
    migrate(db);
    rootId = seedRoot(db, { path: "/music" });
    first = seedTrack(db, { rootId, path: "/music/a.flac", title: "Alpha", durationMs: 180_000 });
    second = seedTrack(db, { rootId, path: "/music/b.flac", title: "Beta", durationMs: 180_000 });
  });

  afterEach(() => db.close());

  it("migrates to the current schema version and has the favourites table", () => {
    expect(getUserVersion(db)).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    expect(countFavorites(db)).toBe(0);
  });

  it("toggles a track on and off and keeps the count honest", () => {
    const on = toggleFavorite(db, first, T0);
    expect(on).toEqual({ trackId: first, favorite: true, favoriteCount: 1 });
    expect(isFavorite(db, first)).toBe(true);

    const off = toggleFavorite(db, first, T0 + 10);
    expect(off).toEqual({ trackId: first, favorite: false, favoriteCount: 0 });
    expect(isFavorite(db, first)).toBe(false);
    expect(countFavorites(db)).toBe(0);
  });

  it("refuses a track that is not in the index", () => {
    expect(toggleFavorite(db, 9_999, T0)).toBeNull();
    expect(countFavorites(db)).toBe(0);
  });

  it("lists newest love first and hides a missing track until it returns", () => {
    toggleFavorite(db, first, T0);
    toggleFavorite(db, second, T0 + 5);
    expect(listFavoriteTracks(db, { limit: 10 }).items.map((track) => track.id)).toEqual([
      second,
      first,
    ]);

    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: second });
    const visible = listFavoriteTracks(db, { limit: 10 });
    expect(visible.items.map((track) => track.id)).toEqual([first]);
    expect(visible.total).toBe(2);

    db.prepare("UPDATE tracks SET missing = 0 WHERE id = :id").run({ id: second });
    expect(listFavoriteTracks(db, { limit: 10 }).items.map((track) => track.id)).toEqual([
      second,
      first,
    ]);
  });

  it("clamps paging and reports the count in library stats", () => {
    toggleFavorite(db, first, T0);
    expect(listFavoriteTracks(db, { limit: 0 })).toEqual({ items: [], total: 1, offset: 0, limit: 0 });
    expect(listFavoriteTracks(db, { limit: 1, offset: 5 }).items).toEqual([]);
    expect(getLibraryStats(db).favoriteCount).toBe(1);
  });
});
