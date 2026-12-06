import { create } from "zustand";

/**
 * Navigation state for the single window.
 *
 * One view is active at a time; the rail, page heads and row clicks all drive this store,
 * so deep-linking is a one-line change. History keeps `back` honest — a music library is a
 * place people wander, and losing their trail is the fastest way to make it feel like a web app.
 */

export type View =
  | { kind: "tracks" }
  | { kind: "albums" }
  | { kind: "album"; albumId: number }
  | { kind: "artists" }
  | { kind: "recent" }
  | { kind: "loved" }
  | { kind: "artist"; artistId: number }
  | { kind: "search" }
  | { kind: "playlist"; playlistId: number }
  | { kind: "folders" }
  | { kind: "preferences" }
  | { kind: "nowplaying" };

/** Preferences sections, addressable from the app menu (⌘, → appearance). */
export type PreferencesSection =
  | "appearance"
  | "playback"

  | "library"
  | "keyboard"
  | "about";

const MAX_HISTORY = 50;

export type InspectorTab = "queue" | "audio" | "lyrics";

interface UiStore {
  view: View;
  history: View[];
  preferencesSection: PreferencesSection;
  /** Which inspector tab the immersive view shows; Q and E switch it from anywhere. */
  nowPlayingTab: InspectorTab;
  searchQuery: string;
  /**
   * How many popover menus are open. Menus own the keyboard while they are up: the global
   * shortcut layer stands down so typing a letter in a menu never reaches the transport.
   */
  menuDepth: number;
  enterMenu(): void;
  exitMenu(): void;
  navigate(view: View): void;
  /** Drops every history entry for a deleted playlist and leaves the page if it is open. */
  forgetPlaylist(playlistId: number): void;
  back(): boolean;
  canGoBack(): boolean;
  setNowPlayingTab(tab: InspectorTab): void;
  openPreferences(section?: PreferencesSection): void;
  /** Opens the immersive view on a tab, or switches tabs without touching history. */
  openNowPlaying(tab: InspectorTab): void;
  setSearchQuery(query: string): void;
  /** Focus request counter: bumping it tells the titlebar to focus its search input. */
  focusSearchRequest: number;
  requestSearchFocus(): void;
}

const sameView = (a: View, b: View): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "album" && b.kind === "album") return a.albumId === b.albumId;
  if (a.kind === "artist" && b.kind === "artist") return a.artistId === b.artistId;
  if (a.kind === "playlist" && b.kind === "playlist") return a.playlistId === b.playlistId;
  if (a.kind === "search" && b.kind === "search") return true;
  return true;
};

export const useUiStore = create<UiStore>()((set, get) => ({
  view: { kind: "tracks" },
  history: [],
  preferencesSection: "appearance",
  nowPlayingTab: "audio",
  searchQuery: "",
  focusSearchRequest: 0,
  menuDepth: 0,

  enterMenu() {
    set({ menuDepth: get().menuDepth + 1 });
  },

  exitMenu() {
    set({ menuDepth: Math.max(0, get().menuDepth - 1) });
  },

  navigate(view) {
    const current = get().view;
    if (sameView(current, view)) return;
    set({
      view,
      history: [...get().history, current].slice(-MAX_HISTORY),
      // Leaving search clears the query; the search view owns its own state while open.
      searchQuery: view.kind === "search" ? get().searchQuery : "",
    });
  },

  forgetPlaylist(playlistId) {
    const current = get().view;
    set({
      history: get().history.filter(
        (entry) => !(entry.kind === "playlist" && entry.playlistId === playlistId),
      ),
      view:
        current.kind === "playlist" && current.playlistId === playlistId
          ? { kind: "tracks" }
          : current,
    });
  },

  back() {
    const history = get().history;
    const previous = history[history.length - 1];
    if (!previous) return false;
    set({ view: previous, history: history.slice(0, -1) });
    return true;
  },

  canGoBack: () => get().history.length > 0,

  setNowPlayingTab(tab) {
    set({ nowPlayingTab: tab });
  },

  openPreferences(section?) {
    if (section !== undefined) set({ preferencesSection: section });
    const current = get().view;
    if (current.kind === "preferences") return;
    set({
      view: { kind: "preferences" },
      history: [...get().history, current].slice(-MAX_HISTORY),
      searchQuery: "",
    });
  },

  openNowPlaying(tab) {
    const current = get().view;
    if (current.kind === "nowplaying") {
      set({ nowPlayingTab: tab });
      return;
    }
    set({
      view: { kind: "nowplaying" },
      history: [...get().history, current].slice(-MAX_HISTORY),
      nowPlayingTab: tab,
    });
  },

  setSearchQuery(query) {
    set({ searchQuery: query });
  },

  requestSearchFocus() {
    set({ focusSearchRequest: get().focusSearchRequest + 1 });
  },
}));

/** Fire-and-forget navigation for code that is not a component. */
export const navigate = (view: View): void => useUiStore.getState().navigate(view);
