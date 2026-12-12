import { afterEach, describe, expect, it } from "vitest";
import { usePlaylists } from "../../../src/renderer/stores/playlistStore";
import type { WireResult } from "../../../src/shared/ipc";
import type { PlaylistDetail, PlaylistItem, PlaylistSummary } from "../../../src/shared/types/playlist";
import type { Track } from "../../../src/shared/types/track";

/** Regression tests for the playlist store (fake preload bridge, no window needed beyond it). */

const ok = <T>(value: T): WireResult<T> => ({ ok: true, value });

function installBridge(zylph: unknown): void {
  (globalThis as Record<string, unknown>).window = { zylph };
}

function track(id: number): Track {
  return {
    id,
    title: `Track ${id}`,
    artistId: null,
    artistName: "Artist",
    albumId: null,
    albumTitle: "Album",
    albumArtistName: null,
    trackNo: null,
    discNo: null,
    year: null,
    durationMs: 10_000,
    codec: "wav",
    bitrateKbps: null,
    sampleRate: 44_100,
    channels: 2,
    bitDepth: 16,
    isLossless: true,
    gainTrackDb: null,
    gainAlbumDb: null,
    artId: null,
    addedAt: 0,
    playCount: 0,
    lastPlayedAt: null,
    missing: false,
  };
}

const summary = (id: number, name: string, itemCount = 0): PlaylistSummary => ({
  id,
  name,
  itemCount,
  durationMs: 0,
  createdAt: 0,
  updatedAt: 0,
});

const item = (itemId: number): PlaylistItem => ({
  itemId,
  position: itemId - 1,
  trackId: itemId,
  track: track(itemId),
  missing: false,
});

function detailPage(id: number, all: PlaylistItem[], offset: number, limit: number): PlaylistDetail {
  return {
    playlist: summary(id, "P", all.length),
    items: { playlistId: id, items: all.slice(offset, offset + limit), total: all.length, offset, limit },
  };
}

afterEach(() => {
  usePlaylists.setState({ playlists: [], detail: null, loading: true, loadingMore: false, error: null, errorScope: null });
});

describe("playlist store regressions", () => {
  it("open() of a nonexistent playlist surfaces an error instead of a forever skeleton", async () => {
    installBridge({ playlists: { get: async () => ok(null) } });
    await usePlaylists.getState().open(999_999);
    expect(usePlaylists.getState().detail).toBeNull();
    expect(usePlaylists.getState().error).toBeTruthy();
    expect(usePlaylists.getState().errorScope).toBe("playlist");
  });

  it("a mutation reload preserves pages the user already scrolled into view", async () => {
    const all = Array.from({ length: 501 }, (_, index) => item(index + 1));
    installBridge({
      playlists: {
        get: async (query: { playlistId: number; offset: number; limit: number }) =>
          ok(detailPage(query.playlistId, all, query.offset, query.limit)),
        list: async () => ok({ items: [], total: 0, offset: 0, limit: 200 }),
        moveItem: async () => ok({ ok: true, itemCount: all.length }),
      },
    });
    await usePlaylists.getState().open(1);
    await usePlaylists.getState().loadMore(1);
    expect(usePlaylists.getState().detail?.items.items).toHaveLength(501);

    await usePlaylists.getState().moveItem(1, 501, 0);
    expect(usePlaylists.getState().detail?.items.items).toHaveLength(501);
  });

  it("refresh() fetches past the first 200 playlists", async () => {
    const many = Array.from({ length: 201 }, (_, index) => summary(index + 1, `P${index}`));
    installBridge({
      playlists: {
        list: async (query: { offset: number; limit: number }) =>
          ok({ items: many.slice(query.offset, query.offset + query.limit), total: many.length, ...query }),
      },
    });
    await usePlaylists.getState().refresh();
    expect(usePlaylists.getState().playlists).toHaveLength(201);
  });

  it("rename re-reads the rail order instead of patching in place", async () => {
    const lists = [summary(1, "Alpha"), summary(2, "Zulu")];
    installBridge({
      playlists: {
        list: async (query: { offset: number; limit: number }) => {
          const sorted = [...lists].sort((a, b) => a.name.localeCompare(b.name));
          return ok({ items: sorted.slice(query.offset, query.offset + query.limit), total: sorted.length, ...query });
        },
        get: async () => ok(detailPage(2, [item(1)], 0, 500)),
        rename: async () => {
          const updated = summary(2, "AAA");
          lists[1] = updated;
          return ok(updated);
        },
      },
    });
    usePlaylists.setState({ playlists: lists, detail: detailPage(2, [item(1)], 0, 500) });
    await usePlaylists.getState().rename(2, "AAA");
    expect(usePlaylists.getState().playlists.map((playlist) => playlist.name)).toEqual(["AAA", "Alpha"]);
  });
});
