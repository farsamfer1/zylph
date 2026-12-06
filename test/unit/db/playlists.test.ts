import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../../../src/main/db/migrate";
import { openMemoryDatabase, type DatabaseHandle } from "../../../src/main/db/open";
import {
  PlaylistError,
  addPlaylistTracks,
  clearPlaylist,
  countPlaylists,
  createPlaylist,
  deletePlaylist,
  getPlaylistDetail,
  getPlaylistExportRows,
  getPlaylistItems,
  getPlaylistSummary,
  listPlaylists,
  movePlaylistItem,
  nextAvailablePlaylistName,
  removePlaylistItemAt,
  removePlaylistItems,
  renamePlaylist,
  resolveTrackIdsByPaths,
  selectM3uExportRows,
} from "../../../src/main/db/queries/playlists";
import { entriesFromTracks, parseM3u, serializeM3u } from "../../../src/main/playlists/m3u";
import { createTempWorkspace, openTestDatabase, percentile } from "../../fixtures/harness";
import { seedRoot, seedTrack, type SeedTrackInput } from "../../fixtures/dbSeed";

/**
 * Playlist persistence: CRUD, stable order, dedupe, missing-track
 * visibility, pagination limits and the m3u export/import seams. The 2,000-item latency
 * numbers at the bottom are the M4 acceptance numbers; they are printed as `PERF ...`.
 */

const T0 = 1_700_000_000_000;

const SEED_TRACKS: ReadonlyArray<Omit<SeedTrackInput, "rootId">> = [
  { path: "/music/esja/01-leaving.flac", title: "Leaving", artist: "Hania Rani", album: "Esja", durationMs: 200_000 },
  { path: "/music/esja/02-glass.flac", title: "Glass", artist: "Hania Rani", album: "Esja", durationMs: 240_000 },
  {
    path: "/music/موسیقی/۰۱-قطعه.flac",
    title: "قطعهٔ اول",
    artist: "هانیه رضایی",
    album: "موسیقی",
    durationMs: 123_000,
  },
  { path: "/music/曲/夜明け.flac", title: "夜明け", artist: "曲線美", album: "夜明け", durationMs: 95_000 },
  { path: "/music/מוזיקה/שיר.flac", title: "שיר אהבה", artist: "עידן רייכל", album: "מוזיקה", durationMs: 180_000 },
  { path: "/music/solo/alpha.flac", title: "Alpha", artist: "Solo Artist", durationMs: 100_000 },
];

interface Fixture {
  db: DatabaseHandle;
  rootId: number;
  trackIds: number[];
  close(): void;
}

function buildFixture(): Fixture {
  const db = openMemoryDatabase();
  migrate(db);
  const rootId = seedRoot(db, { path: "/music" });
  const trackIds = SEED_TRACKS.map((track) => seedTrack(db, { rootId, ...track }));
  return { db, rootId, trackIds, close: () => db.close() };
}

let fixture: Fixture;

beforeEach(() => {
  fixture = buildFixture();
});

afterEach(() => {
  fixture.close();
});

function expectPlaylistError(run: () => unknown, code: PlaylistError["code"]): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PlaylistError);
  if (!(caught instanceof PlaylistError)) throw new Error("expected a PlaylistError");
  expect(caught.code).toBe(code);
}

function itemTrackIds(db: DatabaseHandle, playlistId: number): number[] {
  return db
    .prepare<{ track_id: number }>(
      "SELECT track_id FROM playlist_items WHERE playlist_id = :id ORDER BY position ASC, id ASC",
    )
    .all({ id: playlistId })
    .map((row) => Number(row.track_id));
}

function itemIds(db: DatabaseHandle, playlistId: number): number[] {
  return db
    .prepare<{ id: number }>(
      "SELECT id FROM playlist_items WHERE playlist_id = :id ORDER BY position ASC, id ASC",
    )
    .all({ id: playlistId })
    .map((row) => Number(row.id));
}

function positions(db: DatabaseHandle, playlistId: number): number[] {
  return db
    .prepare<{ position: number }>(
      "SELECT position FROM playlist_items WHERE playlist_id = :id ORDER BY position ASC, id ASC",
    )
    .all({ id: playlistId })
    .map((row) => Number(row.position));
}

function expectContiguous(list: readonly number[]): void {
  expect(list).toEqual(list.map((_value, index) => index));
}

function idAt(values: readonly number[], index: number): number {
  const value = values[index];
  if (value === undefined) throw new Error(`fixture has no id at index ${index}`);
  return value;
}

describe("playlist CRUD", () => {
  it("creates, lists, renames and deletes a playlist with index-derived summaries", () => {
    const { db } = fixture;
    const created = createPlaylist(db, "  Road trip  ", T0);
    expect(created).toMatchObject({
      name: "Road trip",
      itemCount: 0,
      durationMs: 0,
      createdAt: T0,
      updatedAt: T0,
    });
    expect(countPlaylists(db)).toBe(1);

    const page = listPlaylists(db, { offset: 0, limit: 10 });
    expect(page).toMatchObject({ total: 1, offset: 0, limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).toBe(created.id);

    const renamed = renamePlaylist(db, created.id, "Night drive", T0 + 5);
    expect(renamed).toMatchObject({ name: "Night drive", updatedAt: T0 + 5, createdAt: T0 });

    expect(deletePlaylist(db, created.id)).toBe(true);
    expect(deletePlaylist(db, created.id)).toBe(false);
    expect(getPlaylistSummary(db, created.id)).toBeNull();
    expect(countPlaylists(db)).toBe(0);
  });

  it("rejects empty, over-long and case-insensitive duplicate names with tagged errors", () => {
    const { db } = fixture;
    const created = createPlaylist(db, "Chill", T0);
    expectPlaylistError(() => createPlaylist(db, "   ", T0), "INVALID_REQUEST");
    expectPlaylistError(() => createPlaylist(db, "x".repeat(201), T0), "INVALID_REQUEST");
    expectPlaylistError(() => createPlaylist(db, "chill", T0), "NAME_TAKEN");
    const other = createPlaylist(db, "Focus", T0);
    expectPlaylistError(() => renamePlaylist(db, other.id, "CHILL", T0), "NAME_TAKEN");
    expectPlaylistError(() => renamePlaylist(db, created.id, "", T0), "INVALID_REQUEST");
    // Whitespace/newlines are collapsed instead of stored as-is.
    const messy = createPlaylist(db, "A\nB\tC", T0);
    expect(messy.name).toBe("A B C");
    expectPlaylistError(() => renamePlaylist(db, 999_999, "Nowhere", T0), "NOT_FOUND");
  });

  it("returns null/INVALID_REQUEST for the detail query on unknown or invalid ids", () => {
    const { db } = fixture;
    expect(getPlaylistDetail(db, { playlistId: 999_999, offset: 0, limit: 10 })).toBeNull();
    expect(getPlaylistItems(db, { playlistId: 999_999, offset: 0, limit: 10 })).toBeNull();
    expectPlaylistError(() => getPlaylistDetail(db, { playlistId: 0, offset: 0, limit: 10 }), "INVALID_REQUEST");
  });

  it("generates a free name for repeated imports", () => {
    const { db } = fixture;
    createPlaylist(db, "Mix", T0);
    expect(nextAvailablePlaylistName(db, "Mix")).toBe("Mix (2)");
    createPlaylist(db, "Mix (2)", T0);
    expect(nextAvailablePlaylistName(db, "Mix")).toBe("Mix (3)");
    expect(nextAvailablePlaylistName(db, "Fresh")).toBe("Fresh");
  });
});

describe("playlist items: order, dedupe, insertion", () => {
  it("adds tracks in caller order and reports index-derived counts and durations", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "List", T0);
    const added = addPlaylistTracks(db, playlist.id, trackIds, { now: T0 + 10 });
    expect(added).toEqual({ added: 6, skipped: 0, itemCount: 6 });
    expect(itemTrackIds(db, playlist.id)).toEqual(trackIds);
    expectContiguous(positions(db, playlist.id));

    const summary = getPlaylistSummary(db, playlist.id);
    expect(summary?.itemCount).toBe(6);
    expect(summary?.durationMs).toBe(SEED_TRACKS.reduce((total, track) => total + (track.durationMs ?? 0), 0));
    expect(summary?.updatedAt).toBe(T0 + 10);

    const detail = getPlaylistDetail(db, { playlistId: playlist.id, offset: 0, limit: 10 });
    expect(detail?.items.items).toHaveLength(6);
    expect(detail?.items.items[0]?.track?.title).toBe("Leaving");
    expect(detail?.items.items[2]?.track?.artistName).toBe("هانیه رضایی");
    expect(detail?.items.items[3]?.track?.missing).toBe(false);
  });

  it("dedupes within the request and against the playlist, preserving first occurrence order", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Dedupe", T0);
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 0)], {});
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 0), idAt(trackIds, 1)]);

    const added = addPlaylistTracks(
      db,
      playlist.id,
      [idAt(trackIds, 1), idAt(trackIds, 2), idAt(trackIds, 2), 999_999, idAt(trackIds, 0)],
      {},
    );
    expect(added).toEqual({ added: 1, skipped: 4, itemCount: 3 });
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 2)]);

    // A skipped-only call is still a mutation attempt: updated_at moves, no rows change.
    const before = getPlaylistSummary(db, playlist.id)?.updatedAt ?? 0;
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 0)], { now: before + 7 });
    expect(getPlaylistSummary(db, playlist.id)?.updatedAt).toBe(before + 7);
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 2)]);
  });

  it("inserts at an index, shifting the tail and keeping positions contiguous", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Insert", T0);
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 2)], {});
    const inserted = addPlaylistTracks(db, playlist.id, [idAt(trackIds, 3), idAt(trackIds, 4)], { atIndex: 1 });
    expect(inserted).toEqual({ added: 2, skipped: 0, itemCount: 5 });
    expect(itemTrackIds(db, playlist.id)).toEqual([
      idAt(trackIds, 0),
      idAt(trackIds, 3),
      idAt(trackIds, 4),
      idAt(trackIds, 1),
      idAt(trackIds, 2),
    ]);
    expectContiguous(positions(db, playlist.id));

    // Index clamps: past the end appends, negative pins to the front.
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 5)], { atIndex: 999 });
    expect(itemTrackIds(db, playlist.id).at(-1)).toBe(idAt(trackIds, 5));
    // Negative index clamps to the front; remove first so the slot is free.
    removePlaylistItemAt(db, playlist.id, 0);
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 0)], { atIndex: -3 });
    expect(itemTrackIds(db, playlist.id)[0]).toBe(idAt(trackIds, 0));
    expect(itemTrackIds(db, playlist.id)).toHaveLength(6);
    expectContiguous(positions(db, playlist.id));
  });

  it("rejects a non-array trackIds payload before writing anything", () => {
    const { db } = fixture;
    const playlist = createPlaylist(db, "Guard", T0);
    expectPlaylistError(
      () => addPlaylistTracks(db, playlist.id, "not-an-array" as unknown as number[], {}),
      "INVALID_REQUEST",
    );
    expect(itemTrackIds(db, playlist.id)).toEqual([]);
  });

  it("returns null when the playlist is gone", () => {
    const { db, trackIds } = fixture;
    expect(addPlaylistTracks(db, 999_999, trackIds, {})).toBeNull();
    expect(clearPlaylist(db, 999_999)).toBeNull();
    expect(removePlaylistItems(db, 999_999, [1])).toBeNull();
    expect(movePlaylistItem(db, 999_999, 1, 0)).toBeNull();
  });
});

describe("missing tracks never vanish from a playlist", () => {
  it("keeps a missing track as an explicit missing item (flag from track_view)", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Missing", T0);
    addPlaylistTracks(db, playlist.id, trackIds.slice(0, 3), {});
    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: idAt(trackIds, 1) });

    const detail = getPlaylistDetail(db, { playlistId: playlist.id, offset: 0, limit: 10 });
    expect(detail?.playlist.itemCount).toBe(3);
    // Duration comes from the index and only sums still-available tracks.
    expect(detail?.playlist.durationMs).toBe(200_000 + 123_000);
    expect(detail?.items.total).toBe(3);
    const missingItem = detail?.items.items[1];
    expect(missingItem?.missing).toBe(true);
    expect(missingItem?.track).not.toBeNull();
    expect(missingItem?.track?.missing).toBe(true);
    expect(missingItem?.trackId).toBe(idAt(trackIds, 1));
    expect(detail?.items.items.map((item) => item.position)).toEqual([0, 1, 2]);
  });

  it("survives even a hard row deletion: the item stays visible with track null", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Vanished", T0);
    addPlaylistTracks(db, playlist.id, [idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 2)], {});
    // The canonical schema cascades on a hard delete; simulate a database where the row left
    // without the cascade (foreign_keys was OFF) to prove the LEFT JOIN keeps the item.
    db.pragma("foreign_keys = OFF");
    try {
      db.prepare("DELETE FROM tracks WHERE id = :id").run({ id: idAt(trackIds, 2) });
    } finally {
      db.pragma("foreign_keys = ON");
    }

    const detail = getPlaylistDetail(db, { playlistId: playlist.id, offset: 0, limit: 10 });
    expect(detail?.playlist.itemCount).toBe(3);
    const vanished = detail?.items.items[2];
    expect(vanished?.trackId).toBe(idAt(trackIds, 2));
    expect(vanished?.track).toBeNull();
    expect(vanished?.missing).toBe(true);
  });
});

describe("remove, move and clear", () => {
  it("removes by index and by item id, renumbering positions contiguously", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Remove", T0);
    addPlaylistTracks(db, playlist.id, trackIds, {});

    const removedAt = removePlaylistItemAt(db, playlist.id, 2, T0 + 20);
    expect(removedAt).toEqual({ removed: 1, itemCount: 5 });
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 0), idAt(trackIds, 1), idAt(trackIds, 3), idAt(trackIds, 4), idAt(trackIds, 5)]);
    expectContiguous(positions(db, playlist.id));
    expect(getPlaylistSummary(db, playlist.id)?.updatedAt).toBe(T0 + 20);

    const ids = itemIds(db, playlist.id);
    const removed = removePlaylistItems(db, playlist.id, [idAt(ids, 0), idAt(ids, 3)], T0 + 30);
    expect(removed).toEqual({ removed: 2, itemCount: 3 });
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 1), idAt(trackIds, 3), idAt(trackIds, 5)]);
    expectContiguous(positions(db, playlist.id));

    expect(removePlaylistItems(db, playlist.id, [999_999], T0 + 31)).toEqual({ removed: 0, itemCount: 3 });
    expect(removePlaylistItemAt(db, playlist.id, 99, T0 + 32)).toEqual({ removed: 0, itemCount: 3 });
    expectPlaylistError(() => removePlaylistItemAt(db, playlist.id, -1), "INVALID_REQUEST");
  });

  it("moves an item to a clamped target index and renumbers", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Move", T0);
    addPlaylistTracks(db, playlist.id, trackIds.slice(0, 4), {});
    const ids = itemIds(db, playlist.id);
    const moving = idAt(ids, 0);

    expect(movePlaylistItem(db, playlist.id, moving, 2, T0 + 40)).toEqual({ ok: true, itemCount: 4 });
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 1), idAt(trackIds, 2), idAt(trackIds, 0), idAt(trackIds, 3)]);
    expectContiguous(positions(db, playlist.id));

    const last = idAt(ids, 3);
    expect(movePlaylistItem(db, playlist.id, last, 0, T0 + 41)).toEqual({ ok: true, itemCount: 4 });
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 3), idAt(trackIds, 1), idAt(trackIds, 2), idAt(trackIds, 0)]);

    // Out-of-range targets clamp to the ends.
    movePlaylistItem(db, playlist.id, last, 99, T0 + 42);
    expect(itemTrackIds(db, playlist.id)).toEqual([idAt(trackIds, 1), idAt(trackIds, 2), idAt(trackIds, 0), idAt(trackIds, 3)]);
    movePlaylistItem(db, playlist.id, last, -99, T0 + 43);
    expect(itemTrackIds(db, playlist.id)[0]).toBe(idAt(trackIds, 3));

    expect(movePlaylistItem(db, playlist.id, 999_999, 1, T0 + 44)).toEqual({ ok: false, itemCount: 4 });
    expectContiguous(positions(db, playlist.id));
  });

  it("clears all items but keeps the playlist", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Clear", T0);
    addPlaylistTracks(db, playlist.id, trackIds, {});
    expect(clearPlaylist(db, playlist.id, T0 + 50)).toEqual({ removed: 6, itemCount: 0 });
    expect(getPlaylistSummary(db, playlist.id)).toMatchObject({ itemCount: 0, durationMs: 0, updatedAt: T0 + 50 });
    expect(getPlaylistDetail(db, { playlistId: playlist.id, offset: 0, limit: 10 })?.items.items).toEqual([]);
    expectPlaylistError(() => clearPlaylist(db, 0), "INVALID_REQUEST");
  });
});

describe("pagination and limit discipline", () => {
  it("pages playlist summaries and clamps offset/limit", () => {
    const { db } = fixture;
    for (let index = 1; index <= 7; index += 1) createPlaylist(db, `P${index}`, T0 + index);

    const first = listPlaylists(db, { offset: 0, limit: 3 });
    expect(first.items.map((playlist) => playlist.name)).toEqual(["P1", "P2", "P3"]);
    expect(first).toMatchObject({ total: 7, offset: 0, limit: 3 });
    expect(listPlaylists(db, { offset: 3, limit: 3 }).items.map((playlist) => playlist.name)).toEqual([
      "P4",
      "P5",
      "P6",
    ]);
    expect(listPlaylists(db, { offset: 6, limit: 3 }).items.map((playlist) => playlist.name)).toEqual(["P7"]);

    const clamped = listPlaylists(db, { offset: -10, limit: 1_000_000 });
    expect(clamped).toMatchObject({ offset: 0, limit: 500, total: 7 });
    expect(listPlaylists(db, { offset: 0, limit: 0 })).toMatchObject({ total: 7, limit: 0, items: [] });
  });

  it("pages playlist items in stored order and clamps the page bounds", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Pages", T0);
    addPlaylistTracks(db, playlist.id, trackIds, {});

    const page = getPlaylistItems(db, { playlistId: playlist.id, offset: 2, limit: 2 });
    expect(page).toMatchObject({ playlistId: playlist.id, total: 6, offset: 2, limit: 2 });
    expect(page?.items.map((item) => item.position)).toEqual([2, 3]);
    expect(page?.items.map((item) => item.trackId)).toEqual([idAt(trackIds, 2), idAt(trackIds, 3)]);

    expect(getPlaylistItems(db, { playlistId: playlist.id, offset: 99, limit: 5 })?.items).toEqual([]);
    expect(getPlaylistItems(db, { playlistId: playlist.id, offset: 0, limit: 0 })?.items).toEqual([]);
    expect(getPlaylistItems(db, { playlistId: playlist.id, offset: 0, limit: 10_000 })?.limit).toBe(500);
    expect(getPlaylistItems(db, { playlistId: playlist.id, offset: -4, limit: 2 })?.offset).toBe(0);
  });
});

describe("m3u export/import through the data layer", () => {
  it("exports every item in order and re-imports the same tracks losslessly", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Playlist", T0);
    addPlaylistTracks(db, playlist.id, trackIds, {});

    const rows = getPlaylistExportRows(db, playlist.id);
    expect(rows?.map((row) => row.trackId)).toEqual(trackIds);
    expect(rows?.[2]?.path).toBe("/music/موسیقی/۰۱-قطعه.flac");

    const exportable = (rows ?? []).filter(
      (row): row is typeof row & { path: string } => row.path !== null,
    );
    const m3u = serializeM3u(entriesFromTracks(exportable));
    const parsed = parseM3u(m3u, { baseDir: "/" });
    expect(parsed.map((entry) => entry.path)).toEqual(exportable.map((row) => row.path));
    // Byte-stable: export -> parse -> export is identical for unicode/RTL paths.
    expect(serializeM3u(parsed)).toBe(m3u);

    const idsByPath = resolveTrackIdsByPaths(db, parsed.map((entry) => entry.path));
    expect(idsByPath.size).toBe(trackIds.length);
    const imported = createPlaylist(db, "Re-imported", T0);
    const inserted = addPlaylistTracks(
      db,
      imported.id,
      parsed.map((entry) => idsByPath.get(entry.path) ?? 0),
      {},
    );
    expect(inserted?.added).toBe(trackIds.length);
    expect(itemTrackIds(db, imported.id)).toEqual(trackIds);
  });

  it("selects only present tracks for export and counts the rest as skipped", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Export selection", T0);
    addPlaylistTracks(db, playlist.id, trackIds.slice(0, 3), {});
    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: idAt(trackIds, 0) });

    db.pragma("foreign_keys = OFF");
    try {
      db.prepare("DELETE FROM tracks WHERE id = :id").run({ id: idAt(trackIds, 1) });
    } finally {
      db.pragma("foreign_keys = ON");
    }

    const selection = selectM3uExportRows(getPlaylistExportRows(db, playlist.id) ?? []);
    expect(selection.rows.map((row) => row.trackId)).toEqual([idAt(trackIds, 2)]);
    expect(selection.rows.every((row) => row.path.length > 0)).toBe(true);
    expect(selection.skipped).toBe(2);
  });

  it("reports missing tracks honestly: path still exported, unresolved paths absent from the map", () => {
    const { db, trackIds } = fixture;
    const playlist = createPlaylist(db, "Missing export", T0);
    addPlaylistTracks(db, playlist.id, trackIds.slice(0, 2), {});
    db.prepare("UPDATE tracks SET missing = 1 WHERE id = :id").run({ id: idAt(trackIds, 0) });

    const rows = getPlaylistExportRows(db, playlist.id);
    expect(rows?.[0]).toMatchObject({ missing: true, path: SEED_TRACKS[0]?.path });

    db.pragma("foreign_keys = OFF");
    try {
      db.prepare("DELETE FROM tracks WHERE id = :id").run({ id: idAt(trackIds, 1) });
    } finally {
      db.pragma("foreign_keys = ON");
    }
    const rowsAfterDelete = getPlaylistExportRows(db, playlist.id);
    expect(rowsAfterDelete?.[1]).toMatchObject({ missing: true, path: null });

    const resolved = resolveTrackIdsByPaths(db, rowsAfterDelete?.map((row) => row.path ?? "") ?? []);
    expect(resolved.has("/music/esja/01-leaving.flac")).toBe(true);
    expect(resolved.size).toBe(1);
    expect(getPlaylistExportRows(db, 999_999)).toBeNull();
  });
});

describe("order is stable across a close/reopen (restart)", () => {
  it("persists playlist order and positions in a file database", async () => {
    const workspace = await createTempWorkspace("zylph-playlist-restart-");
    try {
      let db = openTestDatabase(workspace.dbPath);
      const rootId = seedRoot(db, { path: "/music" });
      const trackIds = SEED_TRACKS.map((track) => seedTrack(db, { rootId, ...track }));
      const playlist = createPlaylist(db, "Persistent", T0);
      addPlaylistTracks(db, playlist.id, trackIds.slice(0, 5), {});
      const orderBefore = itemTrackIds(db, playlist.id);
      db.close();

      db = openTestDatabase(workspace.dbPath);
      const summary = getPlaylistSummary(db, playlist.id);
      expect(summary?.name).toBe("Persistent");
      expect(summary?.itemCount).toBe(5);
      expect(itemTrackIds(db, playlist.id)).toEqual(orderBefore);
      expectContiguous(positions(db, playlist.id));
      addPlaylistTracks(db, playlist.id, [idAt(trackIds, 5)], {});
      const orderAfter = itemTrackIds(db, playlist.id);
      db.close();

      db = openTestDatabase(workspace.dbPath);
      expect(itemTrackIds(db, playlist.id)).toEqual(orderAfter);
      expect(listPlaylists(db, { offset: 0, limit: 10 }).items[0]?.itemCount).toBe(6);
      db.close();
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("M4 performance acceptance", () => {
  it("2,000-item detail p95 and 500-item append stay inside budget", async () => {
    // File-backed WAL database: the number the app actually sees (not :memory:).
    const workspace = await createTempWorkspace("zylph-playlist-perf-");
    let db: DatabaseHandle | undefined;
    try {
      db = openTestDatabase(workspace.dbPath);
      const rootId = seedRoot(db, { path: "/music" });
      const seeded: number[] = [];
      for (let index = 0; index < 2_500; index += 1) {
        seeded.push(
          seedTrack(db, {
            rootId,
            path: `/music/perf/${String(index).padStart(4, "0")}.flac`,
            title: `Perf ${index}`,
            artist: "Perf Artist",
            album: "Perf Album",
            durationMs: 180_000 + index * 100,
            trackNo: index + 1,
          }),
        );
      }

      const firstIds = seeded.slice(0, 2_000);
      const playlist = createPlaylist(db, "Perf 2k", T0);
      const added = addPlaylistTracks(db, playlist.id, firstIds, {});
      expect(added?.itemCount).toBe(2_000);

      const expectedDurationMs = firstIds.reduce((total, _id, index) => total + 180_000 + index * 100, 0);
      const summary = getPlaylistSummary(db, playlist.id);
      expect(summary?.itemCount).toBe(2_000);
      expect(summary?.durationMs).toBe(expectedDurationMs);

      // Warm the statement cache, then sample 60 random pages of 500 rows.
      getPlaylistItems(db, { playlistId: playlist.id, offset: 0, limit: 500 });
      const samples: number[] = [];
      for (let sample = 0; sample < 60; sample += 1) {
        const offset = (sample * 37) % (2_000 - 500 + 1);
        const startedAt = performance.now();
        const page = getPlaylistItems(db, { playlistId: playlist.id, offset, limit: 500 });
        samples.push(performance.now() - startedAt);
        expect(page?.items).toHaveLength(500);
        expect(page?.items[0]?.position).toBe(offset);
        expect(page?.items[0]?.trackId).toBe(firstIds[offset]);
      }
      const detailP95 = percentile(samples, 95);
      const detailMax = samples.reduce((max, value) => Math.max(max, value), 0);

      // Append 500 items in one transaction into an empty playlist.
      const appendPlaylist = createPlaylist(db, "Perf append", T0);
      const appendStartedAt = performance.now();
      const appended = addPlaylistTracks(db, appendPlaylist.id, seeded.slice(2_000, 2_500), {});
      const appendMs = performance.now() - appendStartedAt;
      expect(appended?.added).toBe(500);
      expectContiguous(positions(db, appendPlaylist.id));

      console.log(
        `PERF playlist_store=wal-file playlist_items=2000 page_limit=500 ` +
          `detail_p95_ms=${detailP95.toFixed(3)} detail_max_ms=${detailMax.toFixed(3)} ` +
          `append_500_one_tx_ms=${appendMs.toFixed(3)}`,
      );
      expect(detailP95).toBeLessThanOrEqual(25);
      expect(appendMs).toBeLessThanOrEqual(50);
    } finally {
      db?.close();
      await workspace.cleanup();
    }
  }, 120_000);
});
