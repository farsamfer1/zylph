import { create } from "zustand";
import type { PlaylistDetail, PlaylistItem, PlaylistSummary } from "../../shared/types/playlist";
import { ipc } from "../ipc/client";

/**
 * Playlists, mirrored from the database. The rail and the open playlist share this store so
 * a rename or an add lands in both without a refresh dance. Order is the database's order:
 * this store never sorts or re-sequences items on its own.
 */

const PAGE = 500;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface PlaylistStore {
  playlists: PlaylistSummary[];
  detail: PlaylistDetail | null;
  loading: boolean;
  /** True while the next page of the open playlist is in flight. */
  loadingMore: boolean;
  error: string | null;

  refresh(): Promise<void>;
  open(playlistId: number): Promise<void>;
  /** Appends the next page of the open playlist's items (playlists can exceed one page). */
  loadMore(playlistId: number): Promise<void>;
  create(name: string): Promise<PlaylistSummary | null>;
  rename(playlistId: number, name: string): Promise<void>;
  remove(playlistId: number): Promise<void>;
  addTracks(playlistId: number, trackIds: readonly number[]): Promise<number>;
  removeItem(playlistId: number, itemId: number): Promise<void>;
  moveItem(playlistId: number, itemId: number, toIndex: number): Promise<void>;
  clear(playlistId: number): Promise<void>;
}

export const usePlaylists = create<PlaylistStore>()((set, get) => {
  const reloadDetail = async (playlistId: number): Promise<void> => {
    const detail = await ipc.playlists.get({ playlistId, offset: 0, limit: PAGE });
    set({ detail });
  };

  return {
    playlists: [],
    detail: null,
    loading: true,
    loadingMore: false,
    error: null,

    async refresh() {
      try {
        const page = await ipc.playlists.list(0, 200);
        set({ playlists: page.items, loading: false });
      } catch (error) {
        set({ loading: false, error: message(error) });
      }
    },

    async open(playlistId) {
      set({ detail: null, loadingMore: false });
      try {
        await reloadDetail(playlistId);
      } catch (error) {
        set({ error: message(error) });
      }
    },

    async loadMore(playlistId) {
      const detail = get().detail;
      if (detail === null || detail.playlist.id !== playlistId || get().loadingMore) return;
      const loaded = detail.items.items.length;
      if (loaded >= detail.items.total || detail.items.total === 0) return;
      set({ loadingMore: true });
      try {
        const next = await ipc.playlists.get({ playlistId, offset: loaded, limit: PAGE });
        const current = get().detail;
        if (next === null || current === null || current.playlist.id !== playlistId) {
          set({ loadingMore: false });
          return;
        }
        const seen = new Set(current.items.items.map((item) => item.itemId));
        const merged = [...current.items.items, ...next.items.items.filter((item) => !seen.has(item.itemId))];
        set({
          detail: {
            playlist: next.playlist,
            items: { ...next.items, items: merged },
          },
          loadingMore: false,
        });
      } catch (error) {
        set({ loadingMore: false, error: message(error) });
      }
    },

    async create(name) {
      try {
        const created = await ipc.playlists.create({ name });
        set({ playlists: [...get().playlists, created] });
        return created;
      } catch (error) {
        set({ error: message(error) });
        return null;
      }
    },

    async rename(playlistId, name) {
      try {
        const updated = await ipc.playlists.rename({ playlistId, name });
        set({ playlists: get().playlists.map((list) => (list.id === playlistId ? updated : list)) });
        await reloadDetail(playlistId);
      } catch (error) {
        set({ error: message(error) });
      }
    },

    async remove(playlistId) {
      try {
        await ipc.playlists.remove({ playlistId });
        set({ playlists: get().playlists.filter((list) => list.id !== playlistId), detail: null });
      } catch (error) {
        set({ error: message(error) });
      }
    },

    async addTracks(playlistId, trackIds) {
      try {
        const result = await ipc.playlists.addTracks({ playlistId, trackIds: [...trackIds] });
        await get().refresh();
        if (get().detail?.playlist.id === playlistId) await reloadDetail(playlistId);
        return result.added;
      } catch (error) {
        set({ error: message(error) });
        return 0;
      }
    },

    async removeItem(playlistId, itemId) {
      try {
        await ipc.playlists.removeItem({ playlistId, itemIds: [itemId] });
        await reloadDetail(playlistId);
        await get().refresh();
      } catch (error) {
        set({ error: message(error) });
      }
    },

    async moveItem(playlistId, itemId, toIndex) {
      try {
        await ipc.playlists.moveItem({ playlistId, itemId, toIndex });
        await reloadDetail(playlistId);
      } catch (error) {
        set({ error: message(error) });
      }
    },

    async clear(playlistId) {
      try {
        await ipc.playlists.clear({ playlistId });
        await reloadDetail(playlistId);
        await get().refresh();
      } catch (error) {
        set({ error: message(error) });
      }
    },
  };
});

/** Items that still point at a playable track, in stored order. */
export const playableItems = (detail: PlaylistDetail | null): PlaylistItem[] =>
  (detail?.items.items ?? []).filter((item) => item.track !== null);
