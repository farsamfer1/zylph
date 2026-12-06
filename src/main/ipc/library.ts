import { dialog, ipcMain, shell } from "electron";
import type { BrowserWindow } from "electron";
import { CHANNELS, type WireResult } from "../../shared/ipc";
import type { LibraryStats } from "../../shared/types/app";
import type {
  DirectoryPickResult,
  FilesPickResult,
  RootAddRequest,
  RootAddResult,
  RootRemoveResult,
  ScanRoot,
} from "../../shared/types/scan";
import type { AlbumQuery } from "../../shared/types/album";
import type { ArtistQuery } from "../../shared/types/artist";
import type { IdRequest } from "../../shared/types/common";
import type { ScanRequest } from "../../shared/types/scan";
import type { SearchQuery } from "../../shared/types/search";
import type { TrackQuery, TrackRemoveRequest, TrackRemoveResult } from "../../shared/types/track";
import type { LyricsResult } from "../../shared/types/lyrics";
import type { RelinkOutcome } from "../../shared/types/relink";
import type { WatchStatus } from "../../shared/types/scan";
import type { LibraryService } from "../library/service";
import { readLyricsForTrack } from "../library/lyrics";
import { relinkMissingTracks } from "../library/relink";
import type { FavoritePage, FavoriteQuery, FavoriteToggleResult } from "../../shared/types/favorite";
import {
  isFavorite,
  listFavoriteTracks,
  toggleFavorite,
} from "../db/queries/favorites";

/**
 * Library / roots / scan IPC handlers.
 * Every handler answers with a tagged result so a thrown error never crosses as a crash.
 */
export interface LibraryIpcContext {
  service: LibraryService;
  getMainWindow(): BrowserWindow | null;
  /** Live folder-watcher status (optional: filesystem watching may be unavailable). */
  getWatchStatus?: () => WatchStatus;
  /** Called after a root is added or removed, so the watcher can rebuild itself. */
  onRootsChanged?: () => void;
}

const ok = <T>(value: T): WireResult<T> => ({ ok: true, value });
const fail = (error: unknown): WireResult<never> => ({
  ok: false,
  error: error instanceof Error ? error.message : String(error),
});

export function registerLibraryIpc({
  service,
  getMainWindow,
  getWatchStatus,
  onRootsChanged,
}: LibraryIpcContext): () => void {
  const invoke = <TReq, TRes>(
    channel: string,
    run: (req: TReq) => TRes | Promise<TRes>,
  ): void => {
    ipcMain.handle(channel, async (_event, req: TReq) => {
      try {
        return ok(await run(req));
      } catch (error) {
        console.error(`[ipc] ${channel} failed`, error);
        return fail(error);
      }
    });
  };

  const getWin = (): BrowserWindow | null => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  invoke<void, LibraryStats>(CHANNELS.libraryGetStats, () => service.getStats());
  invoke<TrackQuery, unknown>(CHANNELS.libraryQueryTracks, (req) => service.queryTracks(req));
  invoke<IdRequest, unknown>(CHANNELS.libraryGetTrack, (req) => service.getTrack(req.id));
  invoke<TrackRemoveRequest, TrackRemoveResult>(CHANNELS.libraryRemoveTracks, (req) =>
    service.removeTracks(req.ids),
  );
  invoke<AlbumQuery, unknown>(CHANNELS.libraryListAlbums, (req) => service.listAlbums(req));
  invoke<IdRequest, unknown>(CHANNELS.libraryGetAlbum, (req) => service.getAlbum(req.id));
  invoke<ArtistQuery, unknown>(CHANNELS.libraryListArtists, (req) => service.listArtists(req));
  invoke<IdRequest, unknown>(CHANNELS.libraryGetArtist, (req) => service.getArtist(req.id));
  invoke<SearchQuery, unknown>(CHANNELS.librarySearch, (req) => service.search(req));

  invoke<IdRequest, { ok: boolean }>(CHANNELS.libraryRevealTrack, (req) => {
    const path = service.trackFilePath(req.id);
    if (!path) return { ok: false };
    shell.showItemInFolder(path);
    return { ok: true };
  });

  invoke<IdRequest, FavoriteToggleResult | null>(CHANNELS.libraryToggleFavorite, (req) =>
    toggleFavorite(service.db, req.id),
  );

  invoke<FavoriteQuery, FavoritePage>(CHANNELS.libraryListFavorites, (req) =>
    listFavoriteTracks(service.db, req ?? {}),
  );

  invoke<IdRequest, { favorite: boolean }>(CHANNELS.libraryFavoriteState, (req) => ({
    favorite: isFavorite(service.db, req.id),
  }));

  invoke<IdRequest, { ok: boolean }>(CHANNELS.libraryMarkTrackMissing, (req) => ({
    ok: service.markTrackMissing(req.id),
  }));

  invoke<IdRequest, LyricsResult | null>(CHANNELS.libraryLyrics, async (req) => {
    const path = service.trackFilePath(req.id);
    if (path === null) return null;
    const lyrics = await readLyricsForTrack(path);
    return lyrics === null ? null : { source: "lrc", fileName: lyrics.fileName, lines: lyrics.lines };
  });

  invoke<void, ScanRoot[]>(CHANNELS.rootsList, () => service.listRoots());

  invoke<void, DirectoryPickResult>(CHANNELS.rootsPickDirectory, async () => {
    const win = getWin();
    const options = { title: "Add music folder", properties: ["openDirectory"] as const };
    const result = win
      ? await dialog.showOpenDialog(win, { ...options, properties: ["openDirectory"] })
      : await dialog.showOpenDialog({ ...options, properties: ["openDirectory"] });
    return { path: result.canceled ? null : (result.filePaths[0] ?? null) };
  });

  invoke<void, FilesPickResult>(CHANNELS.rootsPickFiles, async () => {
    const win = getWin();
    const options: Electron.OpenDialogOptions = {
      title: "Add music files",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "Audio", extensions: ["flac", "mp3", "ogg", "oga", "opus", "wav", "m4a", "m4b", "mp4", "aac"] }],
    };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return { paths: result.canceled ? [] : result.filePaths };
  });

  invoke<RootAddRequest, RootAddResult>(CHANNELS.rootsAdd, (req) => {
    const result = { root: service.addRoot(req.path) };
    onRootsChanged?.();
    return result;
  });
  invoke<IdRequest, RootRemoveResult>(CHANNELS.rootsRemove, async (req) => {
    const result = { removed: await service.removeRoot(req.id) };
    onRootsChanged?.();
    return result;
  });

  invoke<void, WatchStatus>(CHANNELS.libraryWatchStatus, () =>
    getWatchStatus?.() ?? { active: false, folders: 0 },
  );

  invoke<void, RelinkOutcome>(CHANNELS.libraryRelinkMissing, async () => {
    const win = getWin();
    const options: Electron.OpenDialogOptions = {
      title: "Find the folder your music moved to",
      properties: ["openDirectory"],
    };
    const picked = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    const directory = picked.canceled ? null : (picked.filePaths[0] ?? null);
    if (directory === null) {
      return {
        addedRoot: false,
        result: {
          canceled: true,
          relinked: 0,
          stillMissing: service.getStats().missingCount,
          scannedFiles: 0,
        },
      };
    }
    const existingIds = new Set(service.listRoots().map((root) => root.id));
    const root = service.addRoot(directory);
    onRootsChanged?.();
    // The art cache never contains music; keep the walk away from app-owned data.
    const result = await relinkMissingTracks({
      db: service.db,
      directory,
      rootId: root.id,
      ignorePaths: [service.artCacheDir],
    });
    return { addedRoot: !existingIds.has(root.id), result };
  });

  invoke<ScanRequest, unknown>(CHANNELS.scanStart, (req) => service.scanner.start(req));
  invoke<void, unknown>(CHANNELS.scanCancel, () => service.scanner.cancel());
  invoke<void, unknown>(CHANNELS.scanGetStatus, () => service.scanner.getStatus());

  // Coalesced progress is relayed to the window that is actually open.
  const unsubscribe = service.scanner.onProgress((progress) => {
    getWin()?.webContents.send(CHANNELS.scanProgress, progress);
  });

  return unsubscribe;
}
