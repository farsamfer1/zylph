/**
 * The single source of truth for the renderer <-> main contract.
 *
 * Rules:
 * - every channel appears here exactly once, as a constant;
 * - every request/response shape is exported here and imported, never re-declared;
 * - main and the preload both import this file; the renderer only sees `ZylphApi`.
 */

import type { LibraryStats } from "./types/app";
import type { AlbumDetail, AlbumPage, AlbumQuery } from "./types/album";
import type { ArtistDetail, ArtistPage, ArtistQuery } from "./types/artist";
import type { IdRequest, MutationResult } from "./types/common";
import type {
  DirectoryPickResult,
  FilesPickResult,
  RootAddRequest,
  RootAddResult,
  RootRemoveResult,
  ScanProgress,
  ScanRequest,
  ScanRoot,
  ScanStatus,
  WatchStatus,
} from "./types/scan";
import type { SearchQuery, SearchResults } from "./types/search";
import type {
  Track,
  TrackPage,
  TrackQuery,
  TrackRemoveRequest,
  TrackRemoveResult,
} from "./types/track";
import type {
  FavoritePage,
  FavoriteQuery,
  FavoriteStateResult,
  FavoriteToggleResult,
} from "./types/favorite";
import type {
  MostPlayedRequest,
  PlayHistoryEntryRequest,
  PlayHistoryRecordResult,
  RecentTracksRequest,
} from "./types/history";
import type { LyricsResult } from "./types/lyrics";
import type { RelinkOutcome } from "./types/relink";
import type {
  PlaylistAddTracksRequest,
  PlaylistClearResult,
  PlaylistCreateRequest,
  PlaylistDeleteResult,
  PlaylistDetail,
  PlaylistExportM3uRequest,
  PlaylistExportM3uResult,
  PlaylistImportM3uRequest,
  PlaylistImportM3uResult,
  PlaylistItemChangeResult,
  PlaylistItemsQuery,
  PlaylistListQuery,
  PlaylistMoveItemRequest,
  PlaylistMoveResult,
  PlaylistPage,
  PlaylistRefRequest,
  PlaylistRemoveItemsRequest,
  PlaylistRenameRequest,
  PlaylistSummary,
  PlaylistTrackChangeResult,
} from "./types/playlist";

export const CHANNELS = {
  appInfo: "app:info",
  windowMinimize: "window:minimize",
  windowToggleMaximize: "window:toggle-maximize",
  windowClose: "window:close",
  windowSetBackground: "window:set-background",
  // --- M1 library / roots / scan surface (appended) ---
  libraryQueryTracks: "library:query-tracks",
  libraryGetTrack: "library:get-track",
  libraryListAlbums: "library:list-albums",
  libraryGetAlbum: "library:get-album",
  libraryListArtists: "library:list-artists",
  libraryGetArtist: "library:get-artist",
  librarySearch: "library:search",
  libraryGetStats: "library:get-stats",
  libraryRevealTrack: "library:reveal-track",
  libraryMarkTrackMissing: "library:mark-track-missing",
  libraryRemoveTracks: "library:remove-tracks",
  // --- lyrics, relink, folder watching ---
  libraryLyrics: "library:lyrics",
  libraryRelinkMissing: "library:relink-missing",
  libraryWatchStatus: "library:watch-status",
  rootsList: "roots:list",
  rootsPickDirectory: "roots:pick-directory",
  rootsPickFiles: "roots:pick-files",
  rootsAdd: "roots:add",
  rootsRemove: "roots:remove",
  scanStart: "scan:start",
  scanCancel: "scan:cancel",
  scanGetStatus: "scan:get-status",
  scanProgress: "scan:progress",
  // --- M4 playlist surface (appended) ---
  playlistList: "playlist:list",
  playlistGet: "playlist:get",
  playlistCreate: "playlist:create",
  playlistRename: "playlist:rename",
  playlistDelete: "playlist:delete",
  playlistAddTracks: "playlist:add-tracks",
  playlistRemoveItem: "playlist:remove-item",
  playlistMoveItem: "playlist:move-item",
  playlistClear: "playlist:clear",
  playlistImportM3u: "playlist:import-m3u",
  playlistExportM3u: "playlist:export-m3u",
  // --- play history surface (appended) ---
  libraryToggleFavorite: "library:toggle-favorite",
  libraryListFavorites: "library:list-favorites",
  libraryFavoriteState: "library:is-favorite",
  historyRecord: "history:record",
  historyListRecent: "history:list-recent",
  historyListMostPlayed: "history:list-most-played",
  // --- Desktop shell surface (appended) ---
  playerPublish: "player:publish",
  playerGetState: "player:get-state",
  playerState: "player:state",
  playerCommand: "player:command",
  playerDispatch: "player:dispatch",
} as const;

export type ChannelName = (typeof CHANNELS)[keyof typeof CHANNELS];

/** Invokes return a tagged result so a rejected handler never crashes the renderer. */
export type WireResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface AppInfoPaths {
  userDataDir: string;
  databaseFile: string;
  artCacheDir: string;
}

export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  isDev: boolean;
  /** Where the index and artwork cache live; `null` only if resolution failed. */
  paths: AppInfoPaths | null;
  /** Set when this launch had to rebuild an unreadable index (derived data, see §4.1). */
  recovery: { quarantinedPath: string; reason: string } | null;
}

/** Everything the preload exposes as `window.zylph`. */
export interface ZylphApi {
  app: {
    info(): Promise<WireResult<AppInfo>>;
  };
  window: {
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    /** Repaints the native window backdrop so a theme change never flashes the old one. */
    setBackground(color: string): void;
  };
  /** M1 data surface; the preload implements all three. */
  library: LibraryApi;
  roots: RootsApi;
  scan: ScanApi;
  playlists: PlaylistApi;
  history: HistoryApi;
  /** Preload-only helpers: filesystem paths for dropped `<input type=file>`-style objects. */
  files: FilesApi;
}

/** `window.zylph.files` — Electron gives a dropped `File` a real path only in preload. */
export interface FilesApi {
  /** Absolute path of a dropped file, or null when the item is not a local file. */
  pathForFile(file: File): string | null;
}

// ---------------------------------------------------------------------------
// Library / roots / scan surface. Every export
// above is unchanged. Payload types live in src/shared/types/<domain>.ts.
// ---------------------------------------------------------------------------

/** Typed invoke map for the library channels; mirrors `InvokeChannels`. */
export interface LibraryInvokeChannels {
  "library.queryTracks": { req: TrackQuery; res: TrackPage };
  "library.getTrack": { req: IdRequest; res: Track | null };
  "library.listAlbums": { req: AlbumQuery; res: AlbumPage };
  "library.getAlbum": { req: IdRequest; res: AlbumDetail | null };
  "library.listArtists": { req: ArtistQuery; res: ArtistPage };
  "library.getArtist": { req: IdRequest; res: ArtistDetail | null };
  "library.search": { req: SearchQuery; res: SearchResults };
  "library.getStats": { req: void; res: LibraryStats };
  "library.revealTrack": { req: IdRequest; res: MutationResult };
  "library.markTrackMissing": { req: IdRequest; res: MutationResult };
  "library.removeTracks": { req: TrackRemoveRequest; res: TrackRemoveResult };
  "library.readLyrics": { req: IdRequest; res: LyricsResult | null };
  "library.relinkMissing": { req: void; res: RelinkOutcome };
  "library.watchStatus": { req: void; res: WatchStatus };
  "roots.list": { req: void; res: ScanRoot[] };
  "roots.pickDirectory": { req: void; res: DirectoryPickResult };
  "roots.pickFiles": { req: void; res: FilesPickResult };
  "roots.add": { req: RootAddRequest; res: RootAddResult };
  "roots.remove": { req: IdRequest; res: RootRemoveResult };
  "scan.start": { req: ScanRequest; res: ScanStatus };
  "scan.cancel": { req: void; res: ScanStatus };
  "scan.getStatus": { req: void; res: ScanStatus };
}

export type LibraryInvokeChannel = keyof LibraryInvokeChannels;
export type LibraryInvokeReq<K extends LibraryInvokeChannel> = LibraryInvokeChannels[K]["req"];
export type LibraryInvokeRes<K extends LibraryInvokeChannel> = LibraryInvokeChannels[K]["res"];

/** Events pushed main -> renderer by the data layer. */
export interface LibraryEventChannels {
  "scan.progress": ScanProgress;
}

export type LibraryEventChannel = keyof LibraryEventChannels;

/** `window.zylph.library` — read-only library queries plus the two play-time mutations. */
export interface LibraryApi {
  toggleFavorite(req: IdRequest): Promise<WireResult<FavoriteToggleResult | null>>;
  listFavorites(query: FavoriteQuery): Promise<WireResult<FavoritePage>>;
  isFavorite(req: IdRequest): Promise<WireResult<FavoriteStateResult>>;
  queryTracks(req: TrackQuery): Promise<WireResult<TrackPage>>;
  getTrack(req: IdRequest): Promise<WireResult<Track | null>>;
  listAlbums(req: AlbumQuery): Promise<WireResult<AlbumPage>>;
  getAlbum(req: IdRequest): Promise<WireResult<AlbumDetail | null>>;
  listArtists(req: ArtistQuery): Promise<WireResult<ArtistPage>>;
  getArtist(req: IdRequest): Promise<WireResult<ArtistDetail | null>>;
  search(req: SearchQuery): Promise<WireResult<SearchResults>>;
  getStats(): Promise<WireResult<LibraryStats>>;
  revealTrack(req: IdRequest): Promise<WireResult<MutationResult>>;
  markTrackMissing(req: IdRequest): Promise<WireResult<MutationResult>>;
  /** Explicitly forget rows from the index; files on disk are untouched. */
  removeTracks(req: TrackRemoveRequest): Promise<WireResult<TrackRemoveResult>>;
  /** Timed lyrics from a sidecar `.lrc` next to the track, or null when it has none. */
  readLyrics(req: IdRequest): Promise<WireResult<LyricsResult | null>>;
  /** Opens a folder picker and points missing rows at matching files inside it. */
  relinkMissing(): Promise<WireResult<RelinkOutcome>>;
  watchStatus(): Promise<WireResult<WatchStatus>>;
}

/** `window.zylph.roots` — scan roots. Directory picking stays in main (`dialog`). */
export interface RootsApi {
  list(): Promise<WireResult<ScanRoot[]>>;
  pickDirectory(): Promise<WireResult<DirectoryPickResult>>;
  pickFiles(): Promise<WireResult<FilesPickResult>>;
  add(req: RootAddRequest): Promise<WireResult<RootAddResult>>;
  remove(req: IdRequest): Promise<WireResult<RootRemoveResult>>;
}

/** `window.zylph.scan` — one scan at a time; `start` returns immediately. */
export interface ScanApi {
  start(req: ScanRequest): Promise<WireResult<ScanStatus>>;
  cancel(): Promise<WireResult<ScanStatus>>;
  getStatus(): Promise<WireResult<ScanStatus>>;
  /** Coalesced to at most one event every 100 ms; returns an unsubscribe function. */
  onProgress(handler: (progress: ScanProgress) => void): () => void;
}

// ---------------------------------------------------------------------------
// Playlist surface. Every export above is unchanged.
// Payload types live in ./types/playlist.ts.
//
// Wire-up note: add `playlist: PlaylistApi` to `ZylphApi` at the same time
// as the preload object (`app.preload` cannot be edited by this task). It is deliberately
// not added yet so `tsc -p tsconfig.node.json` stays green for the preload meanwhile.
// ---------------------------------------------------------------------------

/** Typed invoke map for the playlist channels; mirrors `LibraryInvokeChannels` above. */
export interface PlaylistInvokeChannels {
  "playlist.list": { req: PlaylistListQuery; res: PlaylistPage };
  "playlist.get": { req: PlaylistItemsQuery; res: PlaylistDetail | null };
  "playlist.create": { req: PlaylistCreateRequest; res: PlaylistSummary };
  "playlist.rename": { req: PlaylistRenameRequest; res: PlaylistSummary };
  "playlist.delete": { req: PlaylistRefRequest; res: PlaylistDeleteResult };
  "playlist.addTracks": { req: PlaylistAddTracksRequest; res: PlaylistTrackChangeResult };
  "playlist.removeItem": { req: PlaylistRemoveItemsRequest; res: PlaylistItemChangeResult };
  "playlist.moveItem": { req: PlaylistMoveItemRequest; res: PlaylistMoveResult };
  "playlist.clear": { req: PlaylistRefRequest; res: PlaylistClearResult };
  "playlist.importM3u": { req: PlaylistImportM3uRequest; res: PlaylistImportM3uResult };
  "playlist.exportM3u": { req: PlaylistExportM3uRequest; res: PlaylistExportM3uResult };
}

export type PlaylistInvokeChannel = keyof PlaylistInvokeChannels;
export type PlaylistInvokeReq<K extends PlaylistInvokeChannel> = PlaylistInvokeChannels[K]["req"];
export type PlaylistInvokeRes<K extends PlaylistInvokeChannel> = PlaylistInvokeChannels[K]["res"];

/**
 * `window.zylph.playlist` — playlist CRUD, ordered-item mutations, and m3u file dialogs.
 * File dialogs stay in main (`dialog.*`): the renderer never sees or chooses a path
 * except the one the user picked in the native dialog.
 */
export interface HistoryApi {
  record(entry: PlayHistoryEntryRequest): Promise<WireResult<PlayHistoryRecordResult>>;
  listRecent(request?: RecentTracksRequest): Promise<WireResult<Track[]>>;
  listMostPlayed(request?: MostPlayedRequest): Promise<WireResult<Track[]>>;
}

export interface PlaylistApi {
  list(query: PlaylistListQuery): Promise<WireResult<PlaylistPage>>;
  get(req: PlaylistItemsQuery): Promise<WireResult<PlaylistDetail | null>>;
  create(req: PlaylistCreateRequest): Promise<WireResult<PlaylistSummary>>;
  rename(req: PlaylistRenameRequest): Promise<WireResult<PlaylistSummary>>;
  delete(req: PlaylistRefRequest): Promise<WireResult<PlaylistDeleteResult>>;
  addTracks(req: PlaylistAddTracksRequest): Promise<WireResult<PlaylistTrackChangeResult>>;
  removeItem(req: PlaylistRemoveItemsRequest): Promise<WireResult<PlaylistItemChangeResult>>;
  moveItem(req: PlaylistMoveItemRequest): Promise<WireResult<PlaylistMoveResult>>;
  clear(req: PlaylistRefRequest): Promise<WireResult<PlaylistClearResult>>;
  importM3u(req: PlaylistImportM3uRequest): Promise<WireResult<PlaylistImportM3uResult>>;
  exportM3u(req: PlaylistExportM3uRequest): Promise<WireResult<PlaylistExportM3uResult>>;
}

// ---------------------------------------------------------------------------
// Desktop shell surface. Appended; every export above is unchanged.
//
// Exactly one playback engine exists, in the main window. The main
// window publishes a coalesced snapshot for the tray label, and the tray's commands
// come back as events the main window applies to its one engine.
// ---------------------------------------------------------------------------

/** The wire mirror of the engine's `PlaybackStatus` (renderer `audio/types.ts`). */
export type ShellPlaybackStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

/**
 * The display snapshot the main window publishes at most ~4 times per second
 *. `publishedAt` is the main-window wall clock at
 * publish time so the tray and future surfaces can interpolate `positionMs` between updates.
 */
export interface PlayerWireSnapshot {
  status: ShellPlaybackStatus;
  trackId: number | null;
  title: string | null;
  artistName: string | null;
  albumTitle: string | null;
  artId: number | null;
  durationMs: number;
  positionMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: "off" | "one" | "all";
  /** `Date.now()` in the publishing (main-window) renderer. */
  publishedAt: number;
}

/** The command subset the tray can originate; mapped onto `PlayerCommand`. */
export type ShellPlayerCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; positionMs: number }
  | { type: "seekBy"; deltaMs: number }
  | { type: "setVolume"; volume: number }
  | { type: "setMuted"; muted: boolean };

const SHELL_STATUS_VALUES: readonly string[] = ["idle", "loading", "playing", "paused", "ended", "error"];
const SHELL_REPEAT_VALUES: readonly string[] = ["off", "one", "all"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableId(value: unknown): value is number | null {
  return value === null || (isFiniteNumber(value) && Number.isInteger(value) && value > 0);
}

/**
 * Runtime guard for the player relay: a payload that crosses a process boundary is
 * never trusted just because TypeScript says so.
 */
export function isPlayerWireSnapshot(value: unknown): value is PlayerWireSnapshot {
  if (!isRecord(value)) return false;
  if (typeof value.status !== "string" || !SHELL_STATUS_VALUES.includes(value.status)) return false;
  if (typeof value.repeat !== "string" || !SHELL_REPEAT_VALUES.includes(value.repeat)) return false;
  return (
    isNullableId(value.trackId) &&
    isNullableString(value.title) &&
    isNullableString(value.artistName) &&
    isNullableString(value.albumTitle) &&
    isNullableId(value.artId) &&
    isFiniteNumber(value.durationMs) &&
    value.durationMs >= 0 &&
    isFiniteNumber(value.positionMs) &&
    value.positionMs >= 0 &&
    isFiniteNumber(value.volume) &&
    value.volume >= 0 &&
    value.volume <= 1 &&
    typeof value.muted === "boolean" &&
    typeof value.shuffle === "boolean" &&
    isFiniteNumber(value.publishedAt) &&
    value.publishedAt >= 0
  );
}

/** Runtime guard for tray commands before they reach the engine. */
export function isShellPlayerCommand(value: unknown): value is ShellPlayerCommand {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "play":
    case "pause":
    case "toggle":
    case "next":
    case "previous":
      return true;
    case "seek":
      return isFiniteNumber(value.positionMs) && value.positionMs >= 0;
    case "seekBy":
      return isFiniteNumber(value.deltaMs);
    case "setVolume":
      return isFiniteNumber(value.volume) && value.volume >= 0 && value.volume <= 1;
    case "setMuted":
      return typeof value.muted === "boolean";
    default:
      return false;
  }
}

/** `window.zylph.player` — the main window publishes state for the tray and accepts its commands. */
export interface PlayerApi {
  /** Main window -> main. Coalesced to <= 4/s by the publisher; fire-and-forget result. */
  publish(snapshot: PlayerWireSnapshot): Promise<WireResult<void>>;
  /** Main window listens for tray commands here; returns an unsubscribe function. */
  onCommand(handler: (command: ShellPlayerCommand) => void): () => void;
}

/**
 * Declaration merge: the desktop shell adds the player relay to the existing `ZylphApi`
 * without touching the existing members above (src/preload/index.ts exposes both).
 */
export interface ZylphApi {
  player: PlayerApi;
}
