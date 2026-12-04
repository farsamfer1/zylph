import { create } from "zustand";
import type { TrackSortField } from "../../shared/types/track";

/**
 * Library presentation preferences: which columns the table shows, and the order the library
 * should be in when it opens. Kept beside the appearance store but separate because these are
 * about rows of data, not the chrome.
 */

export interface ColumnConfig {
  album: boolean;
  year: boolean;
  duration: boolean;
  plays: boolean;
  added: boolean;
}

export interface LibraryPrefs {
  columns: ColumnConfig;
  defaultSort: { field: TrackSortField; dir: "asc" | "desc" };
}

export const DEFAULT_LIBRARY_PREFS: LibraryPrefs = {
  columns: { album: true, year: false, duration: true, plays: false, added: false },
  defaultSort: { field: "addedAt", dir: "desc" },
};

const STORAGE_KEY = "zylph.library.v1";
const SORT_FIELDS: ReadonlyArray<TrackSortField> = [
  "addedAt",
  "title",
  "artist",
  "album",
  "duration",
  "lastPlayedAt",
];

export function loadLibraryPrefs(): LibraryPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_LIBRARY_PREFS;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_LIBRARY_PREFS;
    const record = parsed as Record<string, unknown>;
    const columns = (typeof record.columns === "object" && record.columns !== null
      ? record.columns
      : {}) as Record<string, unknown>;
    const sort = (typeof record.defaultSort === "object" && record.defaultSort !== null
      ? record.defaultSort
      : {}) as Record<string, unknown>;
    const field = SORT_FIELDS.includes(sort.field as TrackSortField)
      ? (sort.field as TrackSortField)
      : DEFAULT_LIBRARY_PREFS.defaultSort.field;
    return {
      columns: {
        album: typeof columns.album === "boolean" ? columns.album : DEFAULT_LIBRARY_PREFS.columns.album,
        year: typeof columns.year === "boolean" ? columns.year : DEFAULT_LIBRARY_PREFS.columns.year,
        duration:
          typeof columns.duration === "boolean" ? columns.duration : DEFAULT_LIBRARY_PREFS.columns.duration,
        plays: typeof columns.plays === "boolean" ? columns.plays : DEFAULT_LIBRARY_PREFS.columns.plays,
        added: typeof columns.added === "boolean" ? columns.added : DEFAULT_LIBRARY_PREFS.columns.added,
      },
      defaultSort: {
        field,
        dir: sort.dir === "asc" || sort.dir === "desc" ? sort.dir : DEFAULT_LIBRARY_PREFS.defaultSort.dir,
      },
    };
  } catch {
    return DEFAULT_LIBRARY_PREFS;
  }
}

function persist(prefs: LibraryPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Presentation only; a blocked write changes nothing else.
  }
}

interface LibraryPrefsState extends LibraryPrefs {
  setColumn(key: keyof ColumnConfig, visible: boolean): void;
  setDefaultSort(field: TrackSortField, dir: "asc" | "desc"): void;
  reset(): void;
}

export const useLibraryPrefs = create<LibraryPrefsState>((set, get) => {
  const initial = loadLibraryPrefs();
  return {
    ...initial,
    setColumn: (key, visible) => {
      const next = { ...get().columns, [key]: visible };
      persist({ columns: next, defaultSort: get().defaultSort });
      set({ columns: next });
    },
    setDefaultSort: (field, dir) => {
      const next = { field, dir };
      persist({ columns: get().columns, defaultSort: next });
      set({ defaultSort: next });
    },
    reset: () => {
      persist(DEFAULT_LIBRARY_PREFS);
      set({ ...DEFAULT_LIBRARY_PREFS, columns: { ...DEFAULT_LIBRARY_PREFS.columns } });
    },
  };
});
