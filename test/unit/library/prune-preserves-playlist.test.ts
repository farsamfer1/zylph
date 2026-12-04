import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../../src/main/db/migrate";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import { listAlbums } from "../../../src/main/db/queries/albums";
import { listArtists } from "../../../src/main/db/queries/artists";
import {
  addPlaylistTracks,
  createPlaylist,
  getPlaylistItems,
  getPlaylistSummary,
} from "../../../src/main/db/queries/playlists";
import { pruneUnseenTracks } from "../../../src/main/db/queries/scan";
import { searchLibrary } from "../../../src/main/db/queries/search";
import { queryTracks } from "../../../src/main/db/queries/tracks";
import { seedRoot, seedTrack } from "../../fixtures/dbSeed";

/**
 * Regression guard for the trust rule "a removed file never destroys user data".
 *
 * The scan used to hard-delete unseen track rows, and `playlist_items.track_id` is
 * ON DELETE CASCADE — so moving one file silently emptied playlist entries. Prune now sets
 * `missing = 1`, which keeps playlist items (and play history) intact while the library,
 * search and browse aggregates continue to hide the track.
 */
describe("prune", () => {
  let db: DatabaseHandle;
  let rootId: number;

  beforeEach(() => {
    db = openMemoryDatabase();
    migrate(db);
    rootId = seedRoot(db, { path: "/music" });
  });

  afterEach(() => db.close());

  /** Marks one track as seen by `scanId`, leaving the rest stale. */
  const seenInScan = (trackId: number, scanId: number): void => {
    db.prepare("UPDATE tracks SET last_seen_scan = :scanId WHERE id = :id").run({ scanId, id: trackId });
  };

  it("keeps playlist items when their file disappears, and restores the track when it returns", () => {
    const kept = seedTrack(db, {
      rootId,
      path: "/music/kept.flac",
      title: "Kept",
      artist: "Nils Frahm",
      album: "All Melody",
    });
    const gone = seedTrack(db, {
      rootId,
      path: "/music/gone.flac",
      title: "Gone",
      artist: "Hania Rani",
      album: "Esja",
    });
    const playlist = createPlaylist(db, "Keepers", 1_700_000_000_000);
    addPlaylistTracks(db, playlist.id, [kept, gone], { now: 1_700_000_000_000 });

    // Scan 2 saw `kept` only: `gone` and its album/artist drop out of the library surface.
    seenInScan(kept, 2);
    expect(pruneUnseenTracks(db, rootId, 2)).toBe(1);

    expect(queryTracks(db, { offset: 0, limit: 50 }).total).toBe(1);
    expect(listAlbums(db, { offset: 0, limit: 50 }).items.map((album) => album.title)).toEqual(["All Melody"]);
    expect(listArtists(db, { offset: 0, limit: 50 }).items.map((artist) => artist.name)).toEqual(["Nils Frahm"]);
    expect(searchLibrary(db, { text: "gone" }).tracks).toHaveLength(0);

    // The playlist item survives and is explicitly flagged, never silently dropped.
    const page = getPlaylistItems(db, { playlistId: playlist.id, offset: 0, limit: 50 });
    expect(page?.items).toHaveLength(2);
    const goneItem = page?.items.find((item) => item.trackId === gone);
    expect(goneItem?.missing).toBe(true);
    expect(goneItem?.track?.title).toBe("Gone");
    expect(getPlaylistSummary(db, playlist.id)?.itemCount).toBe(2);

    // A later scan that sees the file again restores it in place.
    seenInScan(gone, 3);
    db.prepare("UPDATE tracks SET missing = 0, last_seen_scan = 3 WHERE id = :id").run({ id: gone });
    expect(queryTracks(db, { offset: 0, limit: 50 }).total).toBe(2);
    const restored = getPlaylistItems(db, { playlistId: playlist.id, offset: 0, limit: 50 })?.items.find(
      (item) => item.trackId === gone,
    );
    expect(restored?.missing).toBe(false);
  });

  it("hides an album once every one of its tracks is missing", () => {
    const only = seedTrack(db, {
      rootId,
      path: "/music/only.flac",
      title: "Only",
      artist: "Bonobo",
      album: "Migration",
    });
    expect(listAlbums(db, { offset: 0, limit: 50 }).total).toBe(1);

    expect(pruneUnseenTracks(db, rootId, 2)).toBe(1);
    expect(queryTracks(db, { offset: 0, limit: 50 }).total).toBe(0);
    expect(listAlbums(db, { offset: 0, limit: 50 }).total).toBe(0);
    expect(listArtists(db, { offset: 0, limit: 50 }).total).toBe(0);
    // Nothing was deleted: the row is still there, just flagged.
    const row = db.prepare<{ missing: number }>("SELECT missing FROM tracks WHERE id = :id").get({ id: only });
    expect(row?.missing).toBe(1);
    // Pruning again is a no-op, so the scan summary does not keep reporting removals.
    expect(pruneUnseenTracks(db, rootId, 3)).toBe(0);
  });
});
