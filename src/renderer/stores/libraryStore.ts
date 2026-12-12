import { create } from "zustand";
import { loadLibraryPrefs } from "./libraryPrefs";
import type { LibraryStats } from "../../shared/types/app";
import type { ScanProgress, ScanRoot, ScanStatus } from "../../shared/types/scan";
import type { Track, TrackFilter, TrackSort, TrackSortField } from "../../shared/types/track";
import { ipc } from "../ipc/client";

/** Toolbar chips; every chip maps to a real library filter, none is decorative. */
export type LibraryChip = "all" | "lossless" | "missing";

const PAGE_SIZE = 500;

const CHIP_FILTERS: Record<LibraryChip, TrackFilter | undefined> = {
  all: undefined,
  lossless: { isLossless: true },
  missing: { missing: true },
};

const defaultDirection = (field: TrackSortField): TrackSort["dir"] =>
  field === "addedAt" || field === "playCount" || field === "lastPlayedAt" ? "desc" : "asc";

let unsubscribeProgress: (() => void) | null = null;
/** Monotonic request id: a slow response for an older chip/sort must not overwrite a newer one. */
let requestToken = 0;

interface LibraryStore {
  stats: LibraryStats | null;
  tracks: Track[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  /** Non-error status from the last scan request (e.g. skipped unavailable folders). */
  notice: string | null;
  chip: LibraryChip;
  sort: TrackSort;
  roots: ScanRoot[];
  scan: ScanStatus | null;
  progress: ScanProgress | null;

  init(): Promise<void>;
  refresh(): Promise<void>;
  loadMore(): Promise<void>;
  setChip(chip: LibraryChip): Promise<void>;
  setSortField(field: TrackSortField): Promise<void>;
  /** Flips ascending/descending for the current field and reloads. */
  toggleSortDirection(): Promise<void>;
  addFolder(): Promise<void>;
  /** Adds individual files as their own roots (Folders → Add files). */
  addFiles(): Promise<void>;
  rescan(): Promise<void>;
  /** Stops the running scan after the current file; the index keeps everything committed. */
  cancelScan(): Promise<void>;
  /** Removes a root and the index rows that belonged to it. Never touches files. */
  removeFolder(id: number): Promise<boolean>;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const useLibrary = create<LibraryStore>((set, get) => ({
  stats: null,
  tracks: [],
  total: 0,
  loading: true,
  loadingMore: false,
  hasMore: false,
  error: null,
  notice: null,
  chip: "all",
  sort: loadLibraryPrefs().defaultSort,
  roots: [],
  scan: null,
  progress: null,

  async init() {
    unsubscribeProgress?.();
    unsubscribeProgress = ipc.scan.onProgress((progress) => {
      set({ progress });
      // A finished or cancelled run is the only moment the index changed underneath us.
      if (progress.stage === "done" || progress.stage === "cancelled" || progress.stage === "failed") {
        void get().refresh();
        void Promise.all([ipc.scan.getStatus(), ipc.roots.list()])
          .then(([scan, roots]) => set({ scan, roots }))
          .catch((error: unknown) => set({ error: message(error) }));
      }
    });

    try {
      const [roots, scan] = await Promise.all([ipc.roots.list(), ipc.scan.getStatus()]);
      set({ roots, scan });
    } catch (error) {
      set({ error: message(error) });
    }
    await get().refresh();
  },

  async refresh() {
    const token = (requestToken += 1);
    set({ loading: true, error: null });
    try {
      const [page, stats] = await Promise.all([
        ipc.tracks({
          filter: CHIP_FILTERS[get().chip],
          sort: get().sort,
          offset: 0,
          limit: PAGE_SIZE,
        }),
        ipc.stats(),
      ]);
      if (token !== requestToken) return;
      set({
        tracks: page.items,
        total: page.total,
        stats,
        loading: false,
        hasMore: page.items.length < page.total,
      });
    } catch (error) {
      if (token !== requestToken) return;
      set({ loading: false, error: message(error) });
    }
  },

  async loadMore() {
    const { loading, loadingMore, hasMore, tracks, chip, sort } = get();
    if (loading || loadingMore || !hasMore) return;
    const token = requestToken;
    set({ loadingMore: true });
    try {
      const page = await ipc.tracks({
        filter: CHIP_FILTERS[chip],
        sort,
        offset: tracks.length,
        limit: PAGE_SIZE,
      });
      if (token !== requestToken) {
        set({ loadingMore: false });
        return;
      }
      const existing = new Set(tracks.map((track) => track.id));
      const appended = page.items.filter((track) => !existing.has(track.id));
      const next = [...tracks, ...appended];
      set({ tracks: next, total: page.total, loadingMore: false, hasMore: next.length < page.total });
    } catch (error) {
      if (token !== requestToken) {
        set({ loadingMore: false });
        return;
      }
      set({ loadingMore: false, error: message(error) });
    }
  },

  async setChip(chip) {
    set({ chip });
    await get().refresh();
  },

  async setSortField(field) {
    set({ sort: { field, dir: defaultDirection(field) } });
    await get().refresh();
  },

  async toggleSortDirection() {
    const current = get().sort;
    set({ sort: { field: current.field, dir: current.dir === "asc" ? "desc" : "asc" } });
    await get().refresh();
  },

  async addFiles() {
    set({ error: null, notice: null });
    try {
      const picked = await ipc.roots.pickFiles();
      if (picked.paths.length === 0) return;
      for (const path of picked.paths) {
        await ipc.roots.add(path);
      }
      const roots = await ipc.roots.list();
      set({ roots });
      const available = roots.filter((root) => root.available !== false);
      const scan = await ipc.scan.start({
        full: true,
        rootIds: available.map((root) => root.id),
      });
      set({ scan });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async addFolder() {
    set({ error: null, notice: null });
    try {
      const picked = await ipc.roots.pickDirectory();
      if (!picked.path) return;
      const { root } = await ipc.roots.add(picked.path);
      const roots = [...get().roots.filter((r) => r.id !== root.id), root];
      set({ roots });
      const available = roots.filter((entry) => entry.available !== false);
      const scan = await ipc.scan.start({
        full: true,
        rootIds: available.map((entry) => entry.id),
      });
      set({ scan });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async rescan() {
    set({ error: null, notice: null });
    try {
      // Re-read availability now: a drive can be plugged/unplugged since the last roots list.
      const roots = await ipc.roots.list();
      set({ roots });
      const available = roots.filter((root) => root.available !== false);
      if (roots.length > 0 && available.length === 0) {
        set({
          notice:
            "No folders are available to scan. Reconnect the drive, or remove the missing folder in Folders.",
        });
        return;
      }
      if (roots.length === 0) return;
      // Full, not incremental: a rescan is the user asking for the index to match the disk,
      // which includes files that were deleted while Zylph was closed. Only a full scan runs
      // the prune stage that marks vanished tracks missing. Unavailable roots are left alone:
      // scanning them would find zero files and mark their whole library missing.
      const scan = await ipc.scan.start({ full: true, rootIds: available.map((root) => root.id) });
      set({
        scan,
        notice:
          available.length === roots.length
            ? null
            : `${roots.length - available.length} unavailable ${
                roots.length - available.length === 1 ? "folder was" : "folders were"
              } skipped.`,
      });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async cancelScan() {
    try {
      const scan = await ipc.scan.cancel();
      set({ scan });
    } catch (error) {
      set({ error: message(error) });
    }
  },

  async removeFolder(id) {
    try {
      const result = await ipc.roots.remove(id);
      if (!result.removed) return false;
      // The index rows cascade with the root: re-read both the roots and the aggregate stats.
      set({ roots: await ipc.roots.list() });
      await get().refresh();
      return true;
    } catch (error) {
      set({ error: message(error) });
      return false;
    }
  },
}));
