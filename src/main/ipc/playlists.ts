/**
 * Playlist IPC handlers. Mirrors `registerLibraryIpc`:
 * one `ipcMain.handle` per channel, every answer wrapped in the tagged `WireResult`
 * envelope, and no thrown error ever crosses the boundary.
 *
 * Native file dialogs live here, never in the renderer: `playlist:import-m3u` opens the
 * file picker and `playlist:export-m3u` the save dialog. Both require an open window —
 * without one they fail fast with a tagged `UNSUPPORTED` error instead of waiting for a
 * dialog that can never be shown (headless CI, tray-only state).
 *
 * The renderer never receives arbitrary filesystem paths: it names playlist/item/track ids.
 * The only path it ever sees is the file the user just chose in the native dialog.
 */
import { dialog, ipcMain } from "electron";
import type { BrowserWindow } from "electron";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { CHANNELS, type WireResult } from "../../shared/ipc";
import type { IpcErrorCode } from "../../shared/types/common";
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
} from "../../shared/types/playlist";
import type { DatabaseHandle } from "../db/open";
import {
  PlaylistError,
  addPlaylistTracks,
  clearPlaylist,
  createPlaylist,
  deletePlaylist,
  getPlaylistDetail,
  getPlaylistExportRows,
  getPlaylistSummary,
  listPlaylists,
  movePlaylistItem,
  nextAvailablePlaylistName,
  removePlaylistItemAt,
  removePlaylistItems,
  renamePlaylist,
  resolveTrackIdsByPaths,
  selectM3uExportRows,
} from "../db/queries/playlists";
import { entriesFromTracks, parseM3u, serializeM3u } from "../playlists/m3u";

export interface PlaylistIpcContext {
  /** The application's single main-process connection (`LibraryService.db`). */
  db: DatabaseHandle;
  getMainWindow(): BrowserWindow | null;
}

/** Refuse absurdly large playlist files instead of buffering them into the main process. */
const MAX_M3U_BYTES = 16 * 1024 * 1024;

/** Tagged failure with a code the wire envelope does not carry as a field. */
export class PlaylistIpcError extends Error {
  constructor(
    readonly code: IpcErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlaylistIpcError";
  }
}

const ok = <T>(value: T): WireResult<T> => ({ ok: true, value });

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): IpcErrorCode | null {
  if (error instanceof PlaylistIpcError) return error.code;
  // `NAME_TAKEN` is a data-layer tag; the public envelope only knows INVALID_REQUEST.
  if (error instanceof PlaylistError) {
    return error.code === "NAME_TAKEN" ? "INVALID_REQUEST" : error.code;
  }
  return null;
}

/** Unwraps a `null` mutation result into a tagged NOT_FOUND failure. */
function orNotFound<T>(value: T | null, message: string): T {
  if (value === null) throw new PlaylistError("NOT_FOUND", message);
  return value;
}

/** `name` -> a safe `<name>.m3u` suggestion for the save dialog (never a real path). */
function defaultM3uFileName(name: string): string {
  const safe = [...name]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f || '\\/:*?"<>|'.includes(char) ? "_" : char;
    })
    .join("")
    .trim();
  return `${(safe.length > 0 ? safe.slice(0, 120) : "playlist").trim()}.m3u`;
}

function assertReadablePlaylistFile(filePath: string): void {
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch (error) {
    throw new PlaylistIpcError("IO_ERROR", `cannot open playlist file: ${errorMessage(error)}`);
  }
  if (size > MAX_M3U_BYTES) {
    throw new PlaylistIpcError(
      "IO_ERROR",
      `playlist file is ${(size / 1024 / 1024).toFixed(1)} MB; the import limit is 16 MB`,
    );
  }
}

const CANCELED_IMPORT: PlaylistImportM3uResult = {
  canceled: true,
  playlistId: null,
  imported: 0,
  unresolved: 0,
  skipped: 0,
  itemCount: 0,
};

/**
 * Registers every `playlist:*` invoke. Returns an unsubscribe/cleanup function that removes
 * the handlers (called from `will-quit` next to `stopLibraryIpc`).
 */
export function registerPlaylistIpc({ db, getMainWindow }: PlaylistIpcContext): () => void {
  const registered: string[] = [];

  const invoke = <TReq, TRes>(channel: string, run: (request: TReq) => TRes | Promise<TRes>): void => {
    registered.push(channel);
    ipcMain.handle(channel, async (_event, request: TReq) => {
      try {
        return ok(await run(request));
      } catch (error) {
        const code = errorCode(error);
        console.error(`[ipc] ${channel} failed${code ? ` (${code})` : ""}`, error);
        const message = errorMessage(error);
        return { ok: false, error: code ? `${code}: ${message}` : message };
      }
    });
  };

  /** Native dialogs need a live window; without one we fail tagged instead of hanging. */
  const requireWindow = (): BrowserWindow => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) {
      throw new PlaylistIpcError(
        "UNSUPPORTED",
        "native file dialogs require an open window; none is available (headless)",
      );
    }
    return win;
  };

  invoke<PlaylistListQuery, PlaylistPage>(CHANNELS.playlistList, (request) => listPlaylists(db, request));

  invoke<PlaylistItemsQuery, PlaylistDetail | null>(CHANNELS.playlistGet, (request) =>
    getPlaylistDetail(db, request),
  );

  invoke<PlaylistCreateRequest, PlaylistSummary>(CHANNELS.playlistCreate, (request) =>
    createPlaylist(db, request?.name),
  );

  invoke<PlaylistRenameRequest, PlaylistSummary>(CHANNELS.playlistRename, (request) =>
    renamePlaylist(db, request?.playlistId, request?.name),
  );

  invoke<PlaylistRefRequest, PlaylistDeleteResult>(CHANNELS.playlistDelete, (request) => ({
    deleted: deletePlaylist(db, request?.playlistId),
  }));

  invoke<PlaylistAddTracksRequest, PlaylistTrackChangeResult>(
    CHANNELS.playlistAddTracks,
    (request) =>
      orNotFound(
        addPlaylistTracks(db, request?.playlistId, request?.trackIds, { atIndex: request?.atIndex }),
        `playlist ${String(request?.playlistId)} does not exist`,
      ),
  );

  invoke<PlaylistRemoveItemsRequest, PlaylistItemChangeResult>(
    CHANNELS.playlistRemoveItem,
    (request) => {
      if (request?.itemIds !== undefined) {
        return orNotFound(
          removePlaylistItems(db, request.playlistId, request.itemIds),
          `playlist ${String(request.playlistId)} does not exist`,
        );
      }
      if (request?.index !== undefined) {
        return orNotFound(
          removePlaylistItemAt(db, request.playlistId, request.index),
          `playlist ${String(request.playlistId)} does not exist`,
        );
      }
      throw new PlaylistError("INVALID_REQUEST", "playlist.remove-item needs itemIds or index");
    },
  );

  invoke<PlaylistMoveItemRequest, PlaylistMoveResult>(CHANNELS.playlistMoveItem, (request) =>
    orNotFound(
      movePlaylistItem(db, request?.playlistId, request?.itemId, request?.toIndex),
      `playlist ${String(request?.playlistId)} does not exist`,
    ),
  );

  invoke<PlaylistRefRequest, PlaylistClearResult>(CHANNELS.playlistClear, (request) =>
    orNotFound(
      clearPlaylist(db, request?.playlistId),
      `playlist ${String(request?.playlistId)} does not exist`,
    ),
  );

  invoke<PlaylistImportM3uRequest, PlaylistImportM3uResult>(
    CHANNELS.playlistImportM3u,
    async (request) => {
      const win = requireWindow();
      const picked = await dialog.showOpenDialog(win, {
        title: "Import playlist",
        buttonLabel: "Import",
        filters: [
          { name: "M3U playlist", extensions: ["m3u", "m3u8"] },
          { name: "All files", extensions: ["*"] },
        ],
        properties: ["openFile"],
      });
      const filePath = picked.canceled ? undefined : picked.filePaths[0];
      if (!filePath) return CANCELED_IMPORT;

      assertReadablePlaylistFile(filePath);
      let text: string;
      try {
        text = readFileSync(filePath, "utf8");
      } catch (error) {
        throw new PlaylistIpcError("IO_ERROR", `cannot read playlist file: ${errorMessage(error)}`);
      }

      const entries = parseM3u(text, { baseDir: dirname(filePath) });
      const idsByPath = resolveTrackIdsByPaths(
        db,
        entries.map((entry) => entry.path),
      );

      let playlistId: number;
      if (request?.playlistId !== undefined) {
        playlistId = orNotFound(
          getPlaylistSummary(db, request.playlistId),
          `playlist ${String(request.playlistId)} does not exist`,
        ).id;
      } else {
        const fallbackName = basename(filePath, extname(filePath)).trim() || "Imported playlist";
        const name =
          request?.name !== undefined
            ? request.name
            : nextAvailablePlaylistName(db, fallbackName);
        playlistId = createPlaylist(db, name).id;
      }

      const matchedIds: number[] = [];
      let unresolved = 0;
      for (const entry of entries) {
        const trackId = idsByPath.get(entry.path);
        if (trackId === undefined) {
          unresolved += 1;
          continue;
        }
        matchedIds.push(trackId);
      }

      const result = orNotFound(
        addPlaylistTracks(db, playlistId, matchedIds),
        `playlist ${String(playlistId)} does not exist`,
      );
      return {
        canceled: false,
        playlistId,
        imported: result.added,
        unresolved,
        skipped: result.skipped,
        itemCount: result.itemCount,
      };
    },
  );

  invoke<PlaylistExportM3uRequest, PlaylistExportM3uResult>(
    CHANNELS.playlistExportM3u,
    async (request) => {
      const win = requireWindow();
      const summary = orNotFound(
        getPlaylistSummary(db, request?.playlistId),
        `playlist ${String(request?.playlistId)} does not exist`,
      );
      const rows = orNotFound(
        getPlaylistExportRows(db, summary.id),
        `playlist ${summary.id} does not exist`,
      );
      // Missing tracks (and rows whose track row is gone) are reported as skipped, never
      // written with a stale path the receiving player cannot open.
      const { rows: exportable, skipped } = selectM3uExportRows(rows);
      const entries = entriesFromTracks(
        exportable.map((row) => ({
          path: row.path,
          title: row.title,
          artist: row.artistName,
          durationMs: row.durationMs,
        })),
      );

      const saved = await dialog.showSaveDialog(win, {
        title: "Export playlist",
        buttonLabel: "Export",
        defaultPath: defaultM3uFileName(summary.name),
        filters: [
          { name: "M3U playlist", extensions: ["m3u"] },
          { name: "M3U8 playlist", extensions: ["m3u8"] },
        ],
      });
      if (saved.canceled || !saved.filePath) {
        return { canceled: true, path: null, written: 0, skipped };
      }
      try {
        writeFileSync(saved.filePath, serializeM3u(entries), { encoding: "utf8" });
      } catch (error) {
        throw new PlaylistIpcError("IO_ERROR", `cannot write playlist file: ${errorMessage(error)}`);
      }
      return {
        canceled: false,
        path: saved.filePath,
        written: entries.length,
        skipped,
      };
    },
  );

  return () => {
    for (const channel of registered) ipcMain.removeHandler(channel);
  };
}
