import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import { migrate } from "../../../src/main/db/migrate";
import { getAlbum, listAlbums, listAlbumsForArtist } from "../../../src/main/db/queries/albums";
import { getArtist, listArtists } from "../../../src/main/db/queries/artists";
import { addRoot, getRootsForScan, listRoots, removeRoot } from "../../../src/main/db/queries/roots";
import { getLibraryStats } from "../../../src/main/db/queries/stats";
import { buildTrackWhere, getTrack, markTrackMissing, queryTracks, resolveTrackOrderBy } from "../../../src/main/db/queries/tracks";
import { seedArt, seedRoot, seedTrack, type SeedTrackInput } from "../../fixtures/dbSeed";

interface Fixture {
  db: DatabaseHandle;
  rootId: number;
  ids: Record<string, number>;
  close(): void;
}

const T0 = 1_700_000_000_000;

function build(): Fixture {
  const db = openMemoryDatabase();
  migrate(db);
  const rootId = seedRoot(db, { path: "/music" });
  const esjaArt = seedArt(db, { hash: "esja", rawPath: "es/esja.jpg" });
  const spaceArt = seedArt(db, { hash: "spaces", rawPath: "sp/spaces.jpg" });
  const ids: Record<string, number> = {};
  const add = (key: string, input: Omit<SeedTrackInput, "rootId">): void => {
    ids[key] = seedTrack(db, { rootId, ...input });
  };
  add("glass", {
    path: "/music/esja/02-glass.flac",
    title: "Glass",
    artist: "Hania Rani",
    album: "Esja",
    albumArtist: "Hania Rani",
    trackNo: 2,
    discNo: 1,
    year: 2019,
    durationMs: 240_000,
    addedAt: T0 + 1000,
    artId: esjaArt,
  });
  add("leaving", {
    path: "/music/esja/01-leaving.flac",
    title: "Leaving",
    artist: "Hania Rani",
    album: "Esja",
    albumArtist: "Hania Rani",
    trackNo: 1,
    discNo: 1,
    year: 2019,
    durationMs: 200_000,
    addedAt: T0 + 2000,
    playCount: 3,
    lastPlayedAt: T0 + 5000,
  });
  add("esja", {
    path: "/music/esja/03-esja.flac",
    title: "Esja",
    artist: "Hania Rani",
    album: "Esja",
    albumArtist: "Hania Rani",
    trackNo: 3,
    discNo: 1,
    year: 2019,
    durationMs: 300_000,
    addedAt: T0 + 3000,
  });
  add("says", {
    path: "/music/spaces/01-says.mp3",
    title: "Says",
    artist: "Nils Frahm",
    album: "Spaces",
    albumArtist: "Nils Frahm",
    trackNo: 1,
    year: 2013,
    durationMs: 500_000,
    codec: "mp3",
    isLossless: false,
    bitrateKbps: 320,
    addedAt: T0 + 4000,
    playCount: 10,
    lastPlayedAt: T0 + 9000,
    artId: spaceArt,
  });
  add("brushes", {
    path: "/music/spaces/02-toilet-brushes.mp3",
    title: "Toilet Brushes",
    artist: "Nils Frahm",
    album: "Spaces",
    albumArtist: "Nils Frahm",
    trackNo: 2,
    year: 2013,
    durationMs: 700_000,
    codec: "mp3",
    isLossless: false,
    bitrateKbps: 320,
    addedAt: T0 + 5000,
  });
  add("heyjude", {
    path: "/music/beatles/01-hey-jude.wav",
    title: "Hey Jude",
    artist: "The Beatles",
    album: "The Singles",
    albumArtist: "The Beatles",
    trackNo: 1,
    year: 2000,
    durationMs: 400_000,
    codec: "wav",
    addedAt: T0 + 6000,
  });
  add("solo", {
    path: "/music/solo/alpha.flac",
    title: "Alpha",
    artist: "Solo Artist",
    durationMs: 100_000,
    addedAt: T0 + 7000,
  });
  add("missing", {
    path: "/music/gone/ghost.flac",
    title: "Ghost",
    artist: "Hania Rani",
    album: "Esja",
    albumArtist: "Hania Rani",
    durationMs: 123_000,
    addedAt: T0 + 8000,
    missing: true,
  });
  return { db, rootId, ids, close: () => db.close() };
}

let fixture: Fixture;

beforeEach(() => {
  fixture = build();
});

afterEach(() => {
  fixture.close();
});

describe("queryTracks", () => {
  it("returns a title-sorted page that excludes missing rows by default", () => {
    const page = queryTracks(fixture.db, { offset: 0, limit: 100 });
    expect(page.total).toBe(7);
    expect(page.items.map((track) => track.title)).toEqual([
      "Alpha",
      "Esja",
      "Glass",
      "Hey Jude",
      "Leaving",
      "Says",
      "Toilet Brushes",
    ]);
    expect(page.items.map((track) => track.missing)).not.toContain(true);
    expect(page.offset).toBe(0);
    expect(page.limit).toBe(100);
  });

  it("paginates with a stable total and offset/limit clamping", () => {
    const first = queryTracks(fixture.db, { offset: 0, limit: 2 });
    const second = queryTracks(fixture.db, { offset: 2, limit: 2 });
    expect(first.total).toBe(7);
    expect(second.total).toBe(7);
    expect(first.items.map((track) => track.title)).toEqual(["Alpha", "Esja"]);
    expect(second.items.map((track) => track.title)).toEqual(["Glass", "Hey Jude"]);

    const clampedLimit = queryTracks(fixture.db, { offset: 0, limit: 10_000 });
    expect(clampedLimit.limit).toBe(500);
    const negativeOffset = queryTracks(fixture.db, { offset: -10, limit: 1 });
    expect(negativeOffset.offset).toBe(0);
    const badLimit = queryTracks(fixture.db, { offset: 0, limit: Number.NaN });
    expect(badLimit.limit).toBe(100);
    expect(queryTracks(fixture.db, { offset: 0, limit: 0 }).items).toEqual([]);
  });

  it("sorts by every allowlisted field and clamps unknown fields", () => {
    const byArtist = queryTracks(fixture.db, { offset: 0, limit: 2, sort: { field: "artist", dir: "asc" } });
    expect(byArtist.items.map((track) => track.artistName)).toEqual(["Hania Rani", "Hania Rani"]);
    const byArtistDesc = queryTracks(fixture.db, { offset: 0, limit: 2, sort: { field: "artist", dir: "desc" } });
    expect(byArtistDesc.items.map((track) => track.artistName)).toEqual(["The Beatles", "Solo Artist"]);

    const byAlbum = queryTracks(fixture.db, { offset: 0, limit: 3, sort: { field: "album", dir: "asc" } });
    expect(byAlbum.items.map((track) => track.albumTitle)).toEqual(["", "Esja", "Esja"]);

    const byAdded = queryTracks(fixture.db, { offset: 0, limit: 3, sort: { field: "addedAt", dir: "desc" } });
    expect(byAdded.items.map((track) => track.title)).toEqual(["Alpha", "Hey Jude", "Toilet Brushes"]);

    const byDuration = queryTracks(fixture.db, { offset: 0, limit: 2, sort: { field: "duration", dir: "desc" } });
    expect(byDuration.items.map((track) => track.durationMs)).toEqual([700_000, 500_000]);

    const byPlays = queryTracks(fixture.db, {
      offset: 0,
      limit: 3,
      sort: { field: "playCount", dir: "desc" },
    });
    expect(byPlays.items.map((track) => track.playCount)).toEqual([10, 3, 0]);

    const byPlayed = queryTracks(fixture.db, {
      offset: 0,
      limit: 2,
      sort: { field: "lastPlayedAt", dir: "desc" },
    });
    expect(byPlayed.items.map((track) => track.title)).toEqual(["Says", "Leaving"]);

    const byTrackNo = queryTracks(fixture.db, {
      offset: 0,
      limit: 3,
      sort: { field: "trackNo", dir: "asc" },
      filter: { albumId: fixture.db.prepare<{ id: number }>("SELECT id FROM albums WHERE title = 'Esja'").get()?.id },
    });
    expect(byTrackNo.items.map((track) => track.trackNo)).toEqual([1, 2, 3]);

    // Unknown sort field falls back to title rather than reaching SQL.
    const fallback = queryTracks(fixture.db, {
      offset: 0,
      limit: 1,
      sort: { field: "drop table tracks" as never, dir: "asc" },
    });
    expect(fallback.items[0]?.title).toBe("Alpha");
    expect(resolveTrackOrderBy({ field: "title", dir: "desc" })).toContain("DESC");
  });

  it("applies every TrackFilter combinator", () => {
    const esjaId = fixture.db.prepare<{ id: number }>("SELECT id FROM albums WHERE title = 'Esja'").get()?.id;
    const haniaId = fixture.db.prepare<{ id: number }>("SELECT id FROM artists WHERE name = 'Hania Rani'").get()?.id;
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { albumId: esjaId } }).total).toBe(3);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { artistId: haniaId } }).total).toBe(3);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { codec: ["mp3"] } }).total).toBe(2);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { isLossless: false } }).total).toBe(2);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { yearFrom: 2013, yearTo: 2019 } }).total).toBe(5);
    expect(
      queryTracks(fixture.db, { offset: 0, limit: 10, filter: { codec: ["flac"], isLossless: true, yearFrom: 2019 } })
        .total,
    ).toBe(3);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { missing: true } }).total).toBe(1);
    expect(queryTracks(fixture.db, { offset: 0, limit: 10, filter: { codec: [] } }).total).toBe(7);
    expect(buildTrackWhere(undefined).where).toContain("v.missing = 0");
  });

  it("maps rows through track_view (album art fallback, booleans)", () => {
    const track = getTrack(fixture.db, fixture.ids.leaving as number);
    expect(track?.isLossless).toBe(true);
    expect(track?.missing).toBe(false);
    expect(track?.artId).toBeTruthy();
    expect(getTrack(fixture.db, 999_999)).toBeNull();
  });

  it("marks a track missing once and hides it from the hot list", () => {
    const id = fixture.ids.leaving as number;
    expect(markTrackMissing(fixture.db, id)).toBe(true);
    expect(markTrackMissing(fixture.db, id)).toBe(false);
    expect(queryTracks(fixture.db, { offset: 0, limit: 100 }).total).toBe(6);
    expect(getTrack(fixture.db, id)?.missing).toBe(true);
    expect(getLibraryStats(fixture.db).missingCount).toBe(2);
  });
});

describe("albums and artists", () => {
  it("lists albums with non-missing aggregates and sorts", () => {
    const page = listAlbums(fixture.db, { offset: 0, limit: 100 });
    expect(page.total).toBe(3);
    const esja = page.items.find((album) => album.title === "Esja");
    expect(esja?.trackCount).toBe(3);
    expect(esja?.durationMs).toBe(240_000 + 200_000 + 300_000);
    expect(esja?.albumArtistName).toBe("Hania Rani");
    expect(esja?.artId).toBeTruthy();

    const byArtist = listAlbums(fixture.db, { offset: 0, limit: 1, sort: { field: "artist", dir: "asc" } });
    expect(byArtist.items[0]?.albumArtistName).toBe("Hania Rani");
    const byYear = listAlbums(fixture.db, { offset: 0, limit: 10, sort: { field: "year", dir: "desc" } });
    expect(byYear.items.map((album) => album.year)).toEqual([2019, 2013, 2000]);
    const paged = listAlbums(fixture.db, { offset: 1, limit: 1 });
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBe(3);
  });

  it("filters albums by credited artist (track artist or album artist)", () => {
    const haniaId = fixture.db.prepare<{ id: number }>("SELECT id FROM artists WHERE name = 'Hania Rani'").get()?.id;
    const page = listAlbums(fixture.db, { artistId: haniaId, offset: 0, limit: 10 });
    expect(page.items.map((album) => album.title)).toEqual(["Esja"]);
    expect(listAlbumsForArtist(fixture.db, haniaId as number)).toHaveLength(1);
  });

  it("returns album detail with disc/track ordered tracks", () => {
    const album = listAlbums(fixture.db, { offset: 0, limit: 100 }).items.find((item) => item.title === "Esja");
    const detail = getAlbum(fixture.db, album?.id as number);
    expect(detail?.tracks.map((track) => track.trackNo)).toEqual([1, 2, 3]);
    expect(detail?.tracks.map((track) => track.title)).toEqual(["Leaving", "Glass", "Esja"]);
    expect(getAlbum(fixture.db, 999_999)).toBeNull();
  });

  it("lists artists with aggregate counts ordered by sort name", () => {
    const page = listArtists(fixture.db, { offset: 0, limit: 100 });
    const names = page.items.map((artist) => artist.name);
    expect(names[0]).toBe("The Beatles");
    const beatles = page.items.find((artist) => artist.name === "The Beatles");
    expect(beatles?.sortName).toBe("beatles");
    expect(page.items.find((artist) => artist.name === "Nils Frahm")?.trackCount).toBe(2);
    expect(page.items.find((artist) => artist.name === "Nils Frahm")?.albumCount).toBe(1);
    expect(page.total).toBe(4);
    const paged = listArtists(fixture.db, { offset: 1, limit: 1 });
    expect(paged.items).toHaveLength(1);
    expect(paged.total).toBe(4);
  });

  it("returns artist detail with albums", () => {
    const haniaId = fixture.db.prepare<{ id: number }>("SELECT id FROM artists WHERE name = 'Hania Rani'").get()?.id;
    const detail = getArtist(fixture.db, haniaId as number);
    expect(detail?.albumCount).toBe(1);
    expect(detail?.trackCount).toBe(3);
    expect(detail?.albums.map((album) => album.title)).toEqual(["Esja"]);
    expect(getArtist(fixture.db, 999_999)).toBeNull();
  });
});

describe("roots and stats", () => {
  it("adds, lists and removes roots idempotently with cascades", () => {
    const added = addRoot(fixture.db, "/music2", T0);
    expect(added.path).toBe("/music2");
    const again = addRoot(fixture.db, "/music2", T0 + 1);
    expect(again.id).toBe(added.id);
    expect(listRoots(fixture.db)).toHaveLength(2);
    expect(listRoots(fixture.db)[0]?.trackCount).toBe(7);
    expect(getRootsForScan(fixture.db)).toHaveLength(2);
    expect(getRootsForScan(fixture.db, [fixture.rootId])).toHaveLength(1);
    expect(removeRoot(fixture.db, added.id)).toBe(true);
    expect(removeRoot(fixture.db, added.id)).toBe(false);
    expect(listRoots(fixture.db)).toHaveLength(1);
  });

  it("computes LibraryStats", () => {
    addRoot(fixture.db, "/music2", T0);
    const stats = getLibraryStats(fixture.db);
    expect(stats.trackCount).toBe(7);
    expect(stats.albumCount).toBe(3);
    expect(stats.artistCount).toBe(4);
    expect(stats.playlistCount).toBe(0);
    expect(stats.totalDurationMs).toBe(240_000 + 200_000 + 300_000 + 500_000 + 700_000 + 400_000 + 100_000);
    expect(stats.libraryBytes).toBeGreaterThan(0);
    expect(stats.missingCount).toBe(1);
    expect(stats.lastScanAt).toBeNull();
  });

  it("does not count missing-only albums and artists in the headline counts", () => {
    const before = getLibraryStats(fixture.db);
    const ghostId = seedTrack(fixture.db, {
      rootId: fixture.rootId,
      path: "/music/ghost/gone.flac",
      title: "Gone",
      artist: "Ghost Artist",
      album: "Ghost Album",
      missing: true,
    });
    fixture.db.prepare("INSERT INTO favorites(track_id, created_at) VALUES (:id, :now)").run({ id: ghostId, now: T0 });
    const after = getLibraryStats(fixture.db);
    // The album/artist lists hide missing-only rows (HAVING count > 0), so the header
    // counts must not include them either. Loved keeps its existing semantics: a favorite
    // whose file is missing is still counted (removing it is an owner decision).
    expect(after.albumCount).toBe(before.albumCount);
    expect(after.artistCount).toBe(before.artistCount);
    expect(after.favoriteCount).toBe(before.favoriteCount + 1);
    expect(after.missingCount).toBe(before.missingCount + 1);
    expect(after.trackCount).toBe(before.trackCount);
  });
});
