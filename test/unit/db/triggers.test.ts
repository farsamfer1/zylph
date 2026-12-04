import { describe, expect, it } from "vitest";
import { checkFtsIntegrity } from "../../../src/main/db/migrate";
import { openMemoryDatabase } from "../../../src/main/db/open";
import { migrate } from "../../../src/main/db/migrate";
import { seedArt, seedRoot, seedTrack } from "../../fixtures/dbSeed";

function setup() {
  const db = openMemoryDatabase();
  migrate(db);
  const rootId = seedRoot(db, { path: "/music" });
  return { db, rootId, close: () => db.close() };
}

function ftsIds(db: ReturnType<typeof setup>["db"], query: string): number[] {
  return db
    .prepare<{ rowid: number }>("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH :query ORDER BY rowid")
    .all({ query })
    .map((row) => row.rowid);
}

describe("FTS triggers", () => {
  it("indexes title, artist, album and album artist on insert", () => {
    const { db, rootId, close } = setup();
    try {
      const id = seedTrack(db, {
        rootId,
        path: "/music/01.flac",
        title: "Glass",
        artist: "Hania Rani",
        album: "Esja",
        albumArtist: "Hania Rani",
      });
      expect(ftsIds(db, '"glass"')).toEqual([id]);
      expect(ftsIds(db, '"hania"')).toEqual([id]);
      expect(ftsIds(db, '"esja"')).toEqual([id]);
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });

  it("keeps the index in sync on track updates and deletes", () => {
    const { db, rootId, close } = setup();
    try {
      const id = seedTrack(db, { rootId, path: "/music/01.flac", title: "Glass", artist: "Hania Rani", album: "Esja" });
      db.prepare("UPDATE tracks SET title = 'Leaving' WHERE id = :id").run({ id });
      expect(ftsIds(db, '"glass"')).toEqual([]);
      expect(ftsIds(db, '"leaving"')).toEqual([id]);

      db.prepare(
        "UPDATE tracks SET artist_name = 'Nils Frahm', album_title = 'Spaces', album_artist_name = 'Nils Frahm' WHERE id = :id",
      ).run({ id });
      expect(ftsIds(db, '"hania"')).toEqual([]);
      expect(ftsIds(db, '"frahm"')).toEqual([id]);
      expect(ftsIds(db, '"spaces"')).toEqual([id]);

      db.prepare("DELETE FROM tracks WHERE id = :id").run({ id });
      expect(ftsIds(db, '"leaving"')).toEqual([]);
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });

  it("propagates an artist rename to tracks and albums (and through to FTS)", () => {
    const { db, rootId, close } = setup();
    try {
      seedTrack(db, {
        rootId,
        path: "/music/01.flac",
        title: "Glass",
        artist: "Hania Rnani",
        album: "Esja",
        albumArtist: "Hania Rnani",
      });
      const artistId = db.prepare<{ id: number }>("SELECT id FROM artists LIMIT 1").get()?.id as number;
      db.prepare("UPDATE artists SET name = 'Hania Rani' WHERE id = :artistId").run({ artistId });
      expect(db.prepare<{ artist_name: string }>("SELECT artist_name FROM tracks").get()?.artist_name).toBe(
        "Hania Rani",
      );
      expect(db.prepare<{ album_artist_name: string }>("SELECT album_artist_name FROM tracks").get()?.album_artist_name).toBe(
        "Hania Rani",
      );
      expect(ftsIds(db, '"rnani"')).toEqual([]);
      expect(ftsIds(db, '"rani"')).toHaveLength(1);
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });

  it("does not fire the artist trigger when the name is unchanged", () => {
    const { db, rootId, close } = setup();
    try {
      seedTrack(db, { rootId, path: "/music/01.flac", title: "Glass", artist: "Hania Rani", album: "Esja" });
      const artistId = db.prepare<{ id: number }>("SELECT id FROM artists LIMIT 1").get()?.id as number;
      const before = db.prepare<{ artist_name: string }>("SELECT artist_name FROM tracks").get()?.artist_name;
      db.prepare("UPDATE artists SET name = 'Hania Rani' WHERE id = :artistId").run({ artistId });
      expect(db.prepare<{ artist_name: string }>("SELECT artist_name FROM tracks").get()?.artist_name).toBe(before);
    } finally {
      close();
    }
  });

  it("propagates album title and album artist changes to tracks", () => {
    const { db, rootId, close } = setup();
    try {
      seedTrack(db, {
        rootId,
        path: "/music/01.flac",
        title: "Glass",
        artist: "Hania Rani",
        album: "Esja (Deluxe)",
        albumArtist: "Hania Rani",
      });
      const albumId = db.prepare<{ id: number }>("SELECT id FROM albums").get()?.id as number;
      db.prepare("UPDATE albums SET title = 'Esja' WHERE id = :albumId").run({ albumId });
      expect(db.prepare<{ album_title: string }>("SELECT album_title FROM tracks").get()?.album_title).toBe("Esja");
      expect(ftsIds(db, '"deluxe"')).toEqual([]);
      expect(ftsIds(db, '"esja"')).toHaveLength(1);

      db.prepare(
        "INSERT INTO artists(name, name_folded, sort_name, created_at) VALUES ('Nils Frahm', 'nils frahm', 'nils frahm', 1)",
      ).run();
      const otherArtist = db.prepare<{ id: number }>("SELECT id FROM artists WHERE name_folded = 'nils frahm'").get()
        ?.id as number;
      db.prepare("UPDATE albums SET album_artist_id = :otherArtist WHERE id = :albumId").run({ albumId, otherArtist });
      expect(
        db.prepare<{ album_artist_name: string }>("SELECT album_artist_name FROM tracks").get()?.album_artist_name,
      ).toBe("Nils Frahm");
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });

  it("deletes FTS rows when a scan root is removed (cascade)", () => {
    const { db, rootId, close } = setup();
    try {
      seedTrack(db, { rootId, path: "/music/01.flac", title: "Glass" });
      seedTrack(db, { rootId, path: "/music/02.flac", title: "Leaving" });
      db.prepare("DELETE FROM scan_roots WHERE id = :rootId").run({ rootId });
      expect(db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks").get()?.count).toBe(0);
      expect(ftsIds(db, '"glass"')).toEqual([]);
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });

  it("survives deleting an album or artist referenced by tracks (SET NULL)", () => {
    const { db, rootId, close } = setup();
    try {
      seedTrack(db, {
        rootId,
        path: "/music/01.flac",
        title: "Glass",
        artist: "Hania Rani",
        album: "Esja",
        albumArtist: "Hania Rani",
      });
      const artId = seedArt(db, { hash: "abc", rawPath: "ab/abc.jpg" });
      db.prepare("UPDATE albums SET art_id = :artId").run({ artId });
      db.prepare("DELETE FROM albums").run();
      expect(db.prepare<{ album_id: number | null }>("SELECT album_id FROM tracks").get()?.album_id).toBeNull();
      db.prepare("DELETE FROM artists").run();
      expect(db.prepare<{ artist_id: number | null }>("SELECT artist_id FROM tracks").get()?.artist_id).toBeNull();
      checkFtsIntegrity(db);
    } finally {
      close();
    }
  });
});

describe("track_view", () => {
  it("prefers the track art, falls back to the album art", () => {
    const { db, rootId, close } = setup();
    try {
      const albumArt = seedArt(db, { hash: "album-art", rawPath: "al/album-art.jpg" });
      const trackArt = seedArt(db, { hash: "track-art", rawPath: "tr/track-art.jpg" });
      const plain = seedTrack(db, { rootId, path: "/music/01.flac", title: "A", album: "Esja", artist: "Hania Rani" });
      db.prepare("UPDATE albums SET art_id = :albumArt").run({ albumArt });
      expect(db.prepare<{ art_id: number }>("SELECT art_id FROM track_view WHERE id = :plain").get({ plain })?.art_id).toBe(
        albumArt,
      );
      const withOwnArt = seedTrack(db, {
        rootId,
        path: "/music/02.flac",
        title: "B",
        album: "Esja",
        artist: "Hania Rani",
        artId: trackArt,
      });
      expect(
        db.prepare<{ art_id: number }>("SELECT art_id FROM track_view WHERE id = :withOwnArt").get({ withOwnArt })?.art_id,
      ).toBe(trackArt);
      expect(db.prepare<{ art_id: number }>("SELECT art_id FROM tracks WHERE id = :withOwnArt").get({ withOwnArt })?.art_id).toBe(
        trackArt,
      );
    } finally {
      close();
    }
  });
});
