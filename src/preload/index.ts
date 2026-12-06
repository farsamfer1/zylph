import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  CHANNELS,
  type AppInfo,
  type HistoryApi,
  type PlayerApi,
  type PlaylistApi,
  type LibraryApi,
  type LibraryEventChannels,
  type RootsApi,
  type ScanApi,
  type ShellPlayerCommand,
  type ZylphApi,
  type WireResult,
} from "../shared/ipc";

/**
 * The only surface the renderer gets: no Node, no ipcRenderer, no paths.
 * Every call is explicit and returns a tagged result — see src/shared/ipc.ts.
 */

const invoke = <T>(channel: string, payload?: unknown): Promise<WireResult<T>> =>
  ipcRenderer.invoke(channel, payload) as Promise<WireResult<T>>;

const library: LibraryApi = {
  queryTracks: (req) => invoke(CHANNELS.libraryQueryTracks, req),
  getTrack: (req) => invoke(CHANNELS.libraryGetTrack, req),
  listAlbums: (req) => invoke(CHANNELS.libraryListAlbums, req),
  getAlbum: (req) => invoke(CHANNELS.libraryGetAlbum, req),
  listArtists: (req) => invoke(CHANNELS.libraryListArtists, req),
  getArtist: (req) => invoke(CHANNELS.libraryGetArtist, req),
  search: (req) => invoke(CHANNELS.librarySearch, req),
  getStats: () => invoke(CHANNELS.libraryGetStats),
  revealTrack: (req) => invoke(CHANNELS.libraryRevealTrack, req),
  toggleFavorite: (req) => invoke(CHANNELS.libraryToggleFavorite, req),
  listFavorites: (query) => invoke(CHANNELS.libraryListFavorites, query),
  isFavorite: (req) => invoke(CHANNELS.libraryFavoriteState, req),
  markTrackMissing: (req) => invoke(CHANNELS.libraryMarkTrackMissing, req),
  removeTracks: (req) => invoke(CHANNELS.libraryRemoveTracks, req),
  readLyrics: (req) => invoke(CHANNELS.libraryLyrics, req),
  relinkMissing: () => invoke(CHANNELS.libraryRelinkMissing),
  watchStatus: () => invoke(CHANNELS.libraryWatchStatus),
};

const roots: RootsApi = {
  list: () => invoke(CHANNELS.rootsList),
  pickDirectory: () => invoke(CHANNELS.rootsPickDirectory),
  pickFiles: () => invoke(CHANNELS.rootsPickFiles),
  add: (req) => invoke(CHANNELS.rootsAdd, req),
  remove: (req) => invoke(CHANNELS.rootsRemove, req),
};

const scan: ScanApi = {
  start: (req) => invoke(CHANNELS.scanStart, req),
  cancel: () => invoke(CHANNELS.scanCancel),
  getStatus: () => invoke(CHANNELS.scanGetStatus),
  onProgress: (handler: (progress: LibraryEventChannels["scan.progress"]) => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      progress: LibraryEventChannels["scan.progress"],
    ): void => handler(progress);
    ipcRenderer.on(CHANNELS.scanProgress, listener);
    return () => {
      ipcRenderer.removeListener(CHANNELS.scanProgress, listener);
    };
  },
};

const playlists: PlaylistApi = {
  list: (query) => invoke(CHANNELS.playlistList, query),
  get: (req) => invoke(CHANNELS.playlistGet, req),
  create: (req) => invoke(CHANNELS.playlistCreate, req),
  rename: (req) => invoke(CHANNELS.playlistRename, req),
  delete: (req) => invoke(CHANNELS.playlistDelete, req),
  addTracks: (req) => invoke(CHANNELS.playlistAddTracks, req),
  removeItem: (req) => invoke(CHANNELS.playlistRemoveItem, req),
  moveItem: (req) => invoke(CHANNELS.playlistMoveItem, req),
  clear: (req) => invoke(CHANNELS.playlistClear, req),
  importM3u: (req) => invoke(CHANNELS.playlistImportM3u, req),
  exportM3u: (req) => invoke(CHANNELS.playlistExportM3u, req),
};

// ---------------------------------------------------------------------------
// Desktop shell relay: the main window publishes state for the tray and receives its
// commands. The engine stays in the one main window.
// ---------------------------------------------------------------------------

const player: PlayerApi = {
  publish: (snapshot) => invoke(CHANNELS.playerPublish, snapshot),
  onCommand: (handler: (command: ShellPlayerCommand) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, command: ShellPlayerCommand): void =>
      handler(command);
    ipcRenderer.on(CHANNELS.playerCommand, listener);
    return () => {
      ipcRenderer.removeListener(CHANNELS.playerCommand, listener);
    };
  },
};

const history: HistoryApi = {
  record: (entry) => invoke(CHANNELS.historyRecord, entry),
  listRecent: (request) => invoke(CHANNELS.historyListRecent, request),
  listMostPlayed: (request) => invoke(CHANNELS.historyListMostPlayed, request),
};

const api: ZylphApi = {
  app: {
    info: (): Promise<WireResult<AppInfo>> => invoke(CHANNELS.appInfo),
  },
  window: {
    minimize: () => ipcRenderer.send(CHANNELS.windowMinimize),
    toggleMaximize: () => ipcRenderer.send(CHANNELS.windowToggleMaximize),
    close: () => ipcRenderer.send(CHANNELS.windowClose),
    setBackground: (color) => ipcRenderer.send(CHANNELS.windowSetBackground, color),
  },
  library,
  roots,
  scan,
  playlists,
  history,
  player,
  files: {
    // contextIsolation hands the renderer a File without a path; webUtils resolves the
    // real path in the preload, which is the only place Electron allows it.
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file) || null;
      } catch {
        return null;
      }
    },
  },
};

contextBridge.exposeInMainWorld("zylph", api);
