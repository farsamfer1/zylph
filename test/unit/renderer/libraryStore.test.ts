import { afterEach, describe, expect, it } from "vitest";
import { useLibrary } from "../../../src/renderer/stores/libraryStore";
import type { WireResult } from "../../../src/shared/ipc";
import type { LibraryStats } from "../../../src/shared/types/app";
import type { Track, TrackQuery } from "../../../src/shared/types/track";

/** Regression tests for stale library responses overwriting newer chip/sort state. */

const ok = <T>(value: T): WireResult<T> => ({ ok: true, value });

const STATS: LibraryStats = {
  trackCount: 0,
  albumCount: 0,
  artistCount: 0,
  playlistCount: 0,
  favoriteCount: 0,
  totalDurationMs: 0,
  libraryBytes: 0,
  databaseBytes: 0,
  lastScanAt: null,
  missingCount: 0,
};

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

function installBridge(queryTracks: (query: TrackQuery) => Promise<WireResult<{ items: Track[]; total: number; offset: number; limit: number }>>): void {
  (globalThis as Record<string, unknown>).window = {
    zylph: {
      library: { queryTracks, getStats: async () => ok(STATS) },
      scan: { onProgress: () => () => undefined, getStatus: async () => ok(null) },
      roots: { list: async () => ok([]) },
    },
  };
}

interface DeferredPage {
  missing: boolean;
  resolve: (value: WireResult<{ items: Track[]; total: number; offset: number; limit: number }>) => void;
}

const flush = async (): Promise<void> => {
  for (let attempt = 0; attempt < 5; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => {
  useLibrary.setState({ tracks: [], total: 0, chip: "all", loading: false, loadingMore: false, hasMore: false, error: null });
});

describe("library store stale responses", () => {
  it("a slow All response cannot overwrite the newer Missing chip page", async () => {
    const deferreds: DeferredPage[] = [];
    installBridge(
      (query) =>
        new Promise((resolve) => {
          deferreds.push({ missing: query.filter?.missing === true, resolve });
        }),
    );
    useLibrary.setState({ chip: "all", tracks: [], total: 0 });

    const staleAll = useLibrary.getState().refresh();
    const missing = useLibrary.getState().setChip("missing");
    await flush();

    deferreds.find((entry) => entry.missing)?.resolve(ok({ items: [track(99)], total: 1, offset: 0, limit: 500 }));
    await missing;
    deferreds.find((entry) => !entry.missing)?.resolve(ok({ items: [track(1)], total: 5, offset: 0, limit: 500 }));
    await staleAll;

    expect(useLibrary.getState().chip).toBe("missing");
    expect(useLibrary.getState().tracks.map((entry) => entry.id)).toEqual([99]);
  });

  it("a page-2 response for the old chip cannot append onto the new chip page", async () => {
    const stalePages: Array<DeferredPage["resolve"]> = [];
    installBridge(async (query) => {
      if (query.offset > 0) {
        return new Promise((resolve) => {
          stalePages.push(resolve);
        });
      }
      return ok({ items: [track(query.filter?.missing === true ? 99 : 1)], total: 10, offset: 0, limit: 500 });
    });
    useLibrary.setState({ chip: "all", tracks: [track(1)], total: 10, hasMore: true, loading: false, loadingMore: false });

    const stalePage = useLibrary.getState().loadMore();
    await flush();
    await useLibrary.getState().setChip("missing");
    for (const resolve of stalePages) resolve(ok({ items: [track(2)], total: 10, offset: 1, limit: 500 }));
    await stalePage;

    expect(useLibrary.getState().chip).toBe("missing");
    expect(useLibrary.getState().tracks.map((entry) => entry.id)).toEqual([99]);
    expect(useLibrary.getState().loadingMore).toBe(false);
  });
});
