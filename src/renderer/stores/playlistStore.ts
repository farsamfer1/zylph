import { create } from "zustand";
import type { PlaylistDetail, PlaylistItem, PlaylistSummary } from "../../shared/types/playlist";
import { ipc } from "../ipc/client";

/**
 * Playlists, mirrored from the database. The rail and the open playlist share this store so
 * a rename or an add lands in both without a refresh dance. Order is the database's order:
 * this store never sorts or re-sequences items on its own.
 */

const PAGE = 500;

/** Tagged IPC failures arrive as `CODE: message`; the playlist UI shows the human half. */
const message = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(/^[A-Z_]+:\s*/, "");

interface PlaylistStore {
  playlists: PlaylistSummary[];
  detail: PlaylistDetail | null;
  loading: boolean;
  /** True while the next page of the open playlist is in flight. */
  loadingMore: boolean;
  error: string | null;
  /** Which surface should show the error: playlist actions or playlist creation. */
  errorScope: "playlist" | "create" | null;

  /** Clears the last playlist error (shown by the playlist page / rail / track menu). */
  clearError(): void;
  refresh(): Promise<void>;
  open(playlistId: number): Promise<void>;
  /** Appends the next page of the open playlist's items (playlists can exceed one page). */
  loadMore(playlistId: number): Promise<void>;
  /** Reads every page of the open playlist; Play/Shuffle must not stop at the first page. */
  loadAllItems(playlistId: number): Promise<PlaylistItem[]>;
  create(name: string): Promise<PlaylistSummary | null>;
  rename(playlistId: number, name: string): Promise<boolean>;
  remove(playlistId: number): Promise<boolean>;
  addTracks(playlistId: number, trackIds: readonly number[]): Promise<number>;
  removeItem(playlistId: number, itemId: number): Promise<void>;
  moveItem(playlistId: number, itemId: number, toIndex: number): Promise<void>;
  clear(playlistId: number): Promise<void>;
}

export const usePlaylists = create<PlaylistStore>()((set, get) => {
  /** Monotonic request id: a slow response for an older playlist must not replace the open one. */
  let openToken = 0;
  const fetchDetail = (playlistId: number): Promise<PlaylistDetail | null> =>
    ipc.playlists.get({ playlistId, offset: 0, limit: PAGE });
  const reloadDetail = async (playlistId: number): Promise<void> => {
    // Preserve how many pages the user has already scrolled into view: refetching only the
    // first page after a move/remove/add threw away every loaded page past 500 rows.
    const current = get().detail;
    const loaded = current?.playlist.id === playlistId ? current.items.items.length : PAGE;
    const want = Math.max(PAGE, loaded);
    let merged: PlaylistItem[] = [];
    let first: PlaylistDetail | null = null;
    for (let offset = 0; offset < want; offset += PAGE) {
      const page = await ipc.playlists.get({ playlistId, offset, limit: PAGE });
      if (page === null) break;
      first ??= page;
      merged = [...merged, ...page.items.items];
      if (merged.length >= page.items.total) break;
    }
    // Only apply if this playlist is still the open one when the response arrives.
    if (get().detail?.playlist.id === playlistId) {
      set({ detail: first === null ? null : { playlist: first.playlist, items: { ...first.items, items: merged } } });
    }
  };

  return {
    playlists: [],
    detail: null,
    loading: true,
    loadingMore: false,
    error: null,
    errorScope: null,

    clearError() {
      set({ error: null, errorScope: null });
    },

    async refresh() {
      try {
        // Fetch every page: the rail is alphabetical from the database, and stopping at the
        // first 200 made later playlists unreachable once a library grew past that.
        const playlists: PlaylistSummary[] = [];
        for (let offset = 0; ; offset += playlists.length) {
          const page = await ipc.playlists.list(offset, 200);
          playlists.push(...page.items);
          if (page.items.length === 0 || playlists.length >= page.total) break;
        }
        set({ playlists, loading: false });
      } catch (error) {
        set({ loading: false, error: message(error), errorScope: "playlist" });
      }
    },

    async open(playlistId) {
      const token = (openToken += 1);
      set({ detail: null, loadingMore: false, error: null, errorScope: null });
      try {
        const detail = await fetchDetail(playlistId);
        if (token === openToken) {
          // A null detail is a deleted/unknown playlist, not "still loading": without an
          // error the view sits on its skeleton forever (e.g. a restored session naming a
          // playlist that no longer exists).
          set(detail === null ? { detail, error: "This playlist no longer exists.", errorScope: "playlist" } : { detail });
        }
      } catch (error) {
        if (token === openToken) set({ error: message(error), errorScope: "playlist" });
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
        set({ loadingMore: false, error: message(error), errorScope: "playlist" });
      }
    },

    async create(name) {
      set({ error: null, errorScope: null });
      try {
        const created = await ipc.playlists.create({ name });
        // Re-read the database's order instead of appending: the rail is alphabetical.
        await get().refresh();
        return created;
      } catch (error) {
        set({ error: message(error), errorScope: "create" });
        return null;
      }
    },

    async rename(playlistId, name) {
      set({ error: null, errorScope: null });
      try {
        await ipc.playlists.rename({ playlistId, name });
        // Re-read the database's order instead of patching in place: the rail is alphabetical,
        // so a rename can move the playlist's position in it.
        await get().refresh();
        await reloadDetail(playlistId);
        return true;
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
        return false;
      }
    },

    async remove(playlistId) {
      set({ error: null, errorScope: null });
      try {
        await ipc.playlists.remove({ playlistId });
        set({ playlists: get().playlists.filter((list) => list.id !== playlistId), detail: null });
        return true;
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
        return false;
      }
    },

    async addTracks(playlistId, trackIds) {
      set({ error: null, errorScope: null });
      try {
        const result = await ipc.playlists.addTracks({ playlistId, trackIds: [...trackIds] });
        await get().refresh();
        if (get().detail?.playlist.id === playlistId) await reloadDetail(playlistId);
        return result.added;
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
        return 0;
      }
    },

    async loadAllItems(playlistId) {
      const detail = get().detail;
      if (detail === null || detail.playlist.id !== playlistId) return [];
      let items = detail.items.items;
      let total = detail.items.total;
      const seen = new Set(items.map((item) => item.itemId));
      while (items.length < total) {
        const page = await ipc.playlists.get({ playlistId, offset: items.length, limit: PAGE });
        if (page === null) break;
        const fresh = page.items.items.filter((item) => !seen.has(item.itemId));
        if (fresh.length === 0) break;
        for (const item of fresh) seen.add(item.itemId);
        items = [...items, ...fresh];
        total = page.items.total;
      }
      return items;
    },

    async removeItem(playlistId, itemId) {
      try {
        await ipc.playlists.removeItem({ playlistId, itemIds: [itemId] });
        await reloadDetail(playlistId);
        await get().refresh();
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
      }
    },

    async moveItem(playlistId, itemId, toIndex) {
      try {
        await ipc.playlists.moveItem({ playlistId, itemId, toIndex });
        await reloadDetail(playlistId);
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
      }
    },

    async clear(playlistId) {
      try {
        await ipc.playlists.clear({ playlistId });
        await reloadDetail(playlistId);
        await get().refresh();
      } catch (error) {
        set({ error: message(error), errorScope: "playlist" });
      }
    },
  };
});

/**
 * Items that still point at a playable track, in stored order. Missing entries stay in the
 * playlist (and are rendered as missing), but queueing them can only fail at load time, so
 * Play/Shuffle count and start only the items with a file behind them.
 */
export const playableItems = (detail: PlaylistDetail | null): PlaylistItem[] =>
  (detail?.items.items ?? []).filter((item) => item.track !== null && !item.missing);
