/**
 * Cross-domain primitives shared by main, preload and the renderer.
 * Nothing app-specific may import from here.
 */

/** Row handle. The only identifier the renderer ever receives. */
export type Id = number;

/** Epoch milliseconds written by the main process. */
export type EpochMs = number;

export type Codec = "flac" | "mp3" | "ogg" | "opus" | "wav" | "m4a" | "aac" | "other";

export type Platform = "linux" | "darwin" | "win32" | "other";

export type SortDirection = "asc" | "desc";

export type IpcErrorCode =
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "DB_BUSY"
  | "SCAN_IN_PROGRESS"
  | "CANCELLED"
  | "UNSUPPORTED"
  | "IO_ERROR"
  | "INTERNAL";

export interface IpcError {
  code: IpcErrorCode;
  message: string;
  detail?: string;
}

export interface IdRequest {
  id: Id;
}

export interface MutationResult {
  ok: boolean;
}

export interface PerfCounter {
  name: string;
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface PerfCounters {
  uptimeMs: number;
  ipc: PerfCounter[];
  db: PerfCounter[];
  scan: PerfCounter | null;
}

/** Offset pagination is always index-bounded; limits are clamped to [0, 500]. */
export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}
