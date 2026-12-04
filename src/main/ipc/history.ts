/**
 * Play history IPC. Same shape as the playlist handlers: one
 * `ipcMain.handle` per channel, every answer in the tagged `WireResult` envelope, and a
 * failure to record a play never becomes an error the playback path has to handle.
 */
import { ipcMain } from "electron";
import { CHANNELS, type WireResult } from "../../shared/ipc";
import type { IpcErrorCode } from "../../shared/types/common";
import type {
  MostPlayedRequest,
  PlayHistoryEntryRequest,
  RecentTracksRequest,
} from "../../shared/types/history";
import type { Track } from "../../shared/types/track";
import {
  listMostPlayedTracks,
  listRecentTracks,
  recordPlay,
} from "../db/queries/history";
import type { DatabaseHandle } from "../db/open";

export interface HistoryIpcContext {
  /** The application's single main-process connection (`LibraryService.db`). */
  db: DatabaseHandle;
}

const ok = <T>(value: T): WireResult<T> => ({ ok: true, value });

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): IpcErrorCode | null {
  return error instanceof RangeError ? "INVALID_REQUEST" : null;
}

export function registerHistoryIpc({ db }: HistoryIpcContext): () => void {
  const registered: string[] = [];

  const invoke = <TReq, TRes>(channel: string, run: (request: TReq) => TRes): void => {
    registered.push(channel);
    ipcMain.handle(channel, (_event, request: TReq) => {
      try {
        return ok(run(request));
      } catch (error) {
        const code = errorCode(error);
        console.error(`[ipc] ${channel} failed${code ? ` (${code})` : ""}`, error);
        const message = errorMessage(error);
        return { ok: false, error: code ? `${code}: ${message}` : message };
      }
    });
  };

  invoke<PlayHistoryEntryRequest, ReturnType<typeof recordPlay>>(CHANNELS.historyRecord, (entry) =>
    recordPlay(db, entry),
  );
  invoke<RecentTracksRequest | undefined, Track[]>(CHANNELS.historyListRecent, (request) =>
    listRecentTracks(db, request ?? {}),
  );
  invoke<MostPlayedRequest | undefined, Track[]>(CHANNELS.historyListMostPlayed, (request) =>
    listMostPlayedTracks(db, request ?? {}),
  );

  return () => {
    for (const channel of registered) ipcMain.removeHandler(channel);
  };
}
