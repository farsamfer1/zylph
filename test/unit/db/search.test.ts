import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../../src/main/db/migrate";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import { searchLibrary } from "../../../src/main/db/queries/search";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";

let db: DatabaseHandle;
let rootId: number;

beforeEach(() => {
  db = openMemoryDatabase();
  migrate(db);
  rootId = seedRoot(db, { path: "/music" });
});

afterEach(() => {
  db.close();
});

function add(title: string, extra: Partial<Parameters<typeof seedTrack>[1]> = {}): number {
  return seedTrack(db, {
    rootId,
    path: `/music/${title.replace(/\s+/g, "-")}-${Math.random().toString(36).slice(2, 8)}.flac`,
    title,
    ...extra,
  });
}

describe("searchLibrary", () => {
  it("matches titles and returns the documented result shape", () => {
    const id = add("Glass", { artist: "Hania Rani", album: "Esja", albumArtist: "Hania Rani" });
    add("Leaving", { artist: "Hania Rani", album: "Esja", albumArtist: "Hania Rani" });
    const results = searchLibrary(db, { text: "glass" });
    expect(results.tracks.map((track) => track.id)).toEqual([id]);
    expect(results.tookMs).toBeGreaterThanOrEqual(0);
    expect(results.truncated).toBe(false);
    expect(searchLibrary(db, { text: "esj" }).albums.map((album) => album.title)).toContain("Esja");
    expect(searchLibrary(db, { text: "hani" }).artists.map((artist) => artist.name)).toContain("Hania Rani");
  });

  it("supports prefix search for as-you-type (last token gets *)", () => {
    add("Glass");
    add("Glacier");
    add("Leaving");
    const results = searchLibrary(db, { text: "gla" });
    expect(results.tracks.map((track) => track.title).sort()).toEqual(["Glacier", "Glass"]);
  });

  it("is diacritics-insensitive but matches exact folded keys", () => {
    add("Sigur Rós — Ágætis byrjun", { artist: "Sigur Rós", album: "Ágætis byrjun", albumArtist: "Sigur Rós" });
    add("Jóga", { artist: "Björk", album: "Homogenic", albumArtist: "Björk" });
    expect(searchLibrary(db, { text: "sigur ros" }).tracks).toHaveLength(1);
    expect(searchLibrary(db, { text: "sigur rós" }).tracks).toHaveLength(1);
    expect(searchLibrary(db, { text: "bjork" }).tracks).toHaveLength(1);
    expect(searchLibrary(db, { text: "joga" }).tracks).toHaveLength(1);
  });

  it("matches RTL and CJK titles", () => {
    add("أغنية الغروب", { artist: "فيروز", album: "موسيقى الليل" });
    add("夜の音楽", { artist: "坂本龍一", album: "夜の音楽" });
    expect(searchLibrary(db, { text: "الغروب" }).tracks).toHaveLength(1);
    expect(searchLibrary(db, { text: "夜の音楽" }).tracks).toHaveLength(1);
  });

  it("ranks title matches above album-only matches via bm25 weights", () => {
    const titleMatch = add("Needle", { artist: "A", album: "Other" });
    const albumMatch = add("Something Else", { artist: "B", album: "Needle" });
    const results = searchLibrary(db, { text: "needle" });
    expect(results.tracks.map((track) => track.id)).toEqual([titleMatch, albumMatch]);
  });

  it("matches multiple tokens across columns", () => {
    add("Glass", { artist: "Hania Rani", album: "Esja" });
    add("Says", { artist: "Nils Frahm", album: "Spaces" });
    const results = searchLibrary(db, { text: "hania glass" });
    expect(results.tracks.map((track) => track.title)).toEqual(["Glass"]);
  });

  it("never throws on FTS syntax and returns empty results for nothing searchable", () => {
    add("Rock Lobster");
    expect(() => searchLibrary(db, { text: 'rock OR "jazz" NOT (blues) -metal*' })).not.toThrow();
    expect(searchLibrary(db, { text: "   " })).toEqual({
      tracks: [],
      albums: [],
      artists: [],
      tookMs: 0,
      truncated: false,
    });
    expect(searchLibrary(db, { text: '"""' }).tracks).toEqual([]);
  });

  it("clamps the track limit to [1, 200] and reports truncation", () => {
    for (let index = 0; index < 5; index += 1) add(`Track ${index}`);
    const limited = searchLibrary(db, { text: "track", limit: 2 });
    expect(limited.tracks).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    const generous = searchLibrary(db, { text: "track", limit: 50 });
    expect(generous.tracks).toHaveLength(5);
    expect(generous.truncated).toBe(false);
    const zero = searchLibrary(db, { text: "track", limit: 0 });
    expect(zero.tracks.length).toBe(5);
    expect(searchLibrary(db, { text: "track", limit: 10_000 }).tracks.length).toBe(5);
  });

  it("caps album and artist prefix groups at 8", () => {
    for (let index = 0; index < 12; index += 1) {
      add(`Prefix Song ${index}`, { artist: `Prefix Artist ${index}`, album: `Prefix Album ${index}` });
    }
    const results = searchLibrary(db, { text: "prefix" });
    expect(results.albums).toHaveLength(8);
    expect(results.artists).toHaveLength(8);
  });

  it("excludes missing tracks from results", () => {
    const id = add("Ghost Track");
    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id });
    expect(searchLibrary(db, { text: "ghost" }).tracks).toEqual([]);
  });
});
