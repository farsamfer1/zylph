/**
 * Scan domain types: roots, status, coalesced progress and the worker message protocol
 *.
 */
import type { EpochMs, Id } from "./common";

export interface ScanRoot {
  id: Id;
  path: string;
  addedAt: EpochMs;
  trackCount: number;
  /** False when the folder is not currently reachable (unplugged drive, renamed folder). */
  available?: boolean;
  /** True when this root is a single file added with "Add files". */
  isFile?: boolean;
}

/** Live state of the folder watcher shown on the Folders screen. */
export interface WatchStatus {
  /** Folders currently watched (0 when watching is unavailable in this environment). */
  folders: number;
  /** False when the platform/filesystem refused to watch (manual rescan still works). */
  active: boolean;
}

export interface RootAddRequest {
  path: string;
}

export interface RootAddResult {
  root: ScanRoot;
}

export interface RootRemoveResult {
  removed: boolean;
}

export interface FilesPickResult {
  paths: string[];
}

export interface DirectoryPickResult {
  path: string | null;
}

export type ScanStage =
  | "enumerate"
  | "diff"
  | "extract"
  | "upsert"
  | "prune"
  | "finalize"
  | "done"
  | "cancelled"
  | "failed";

export type ScanRunState = "idle" | "running" | "cancelling";

/**
 * Why a file was not indexed. Reported as counts per reason; the main process never
 * forwards the offending path to the renderer.
 */
export type ScanSkipReason =
  | "unsupported-extension"
  | "unreadable"
  | "corrupt"
  | "no-audio"
  | "zero-duration";

export type ScanSkipCounts = Partial<Record<ScanSkipReason, number>>;

export interface ScanStatus {
  state: ScanRunState;
  scanId: number;
  startedAt: EpochMs | null;
  rootIds: Id[];
  full: boolean;
  /** Summary of the last finished scan, if any (appended for the settings/library UI). */
  lastSummary: ScanSummary | null;
  /** Message of the last failed scan, cleared when a new scan starts (appended for the UI). */
  lastError: string | null;
}

export interface ScanProgress {
  scanId: number;
  state: ScanRunState;
  stage: ScanStage;
  /** Root currently being enumerated/extracted; null between roots or before the walk. */
  currentRootId: number | null;
  filesTotal: number | null;
  filesProcessed: number;
  tracksAdded: number;
  tracksUpdated: number;
  tracksRemoved: number;
  errorCount: number;
  elapsedMs: number;
  /** Skipped-file count and per-reason breakdown (never silently dropped). */
  skipped: number;
  skipReasons: ScanSkipCounts;
}

export interface ScanRequest {
  full?: boolean;
  /**
   * Incremental scan that also runs the prune stage. Used for startup reconciliation: it is
   * cheap (unchanged files are stamped, not re-extracted) but still marks vanished files missing.
   */
  reconcile?: boolean;
  rootIds?: Id[];
}

/** Final result of a scan run; persisted to `meta.last_scan_summary` as JSON. */
export interface ScanSummary {
  scanId: number;
  state: "done" | "cancelled";
  full: boolean;
  rootIds: Id[];
  startedAt: EpochMs;
  endedAt: EpochMs;
  elapsedMs: number;
  filesTotal: number;
  filesProcessed: number;
  unchanged: number;
  tracksAdded: number;
  tracksUpdated: number;
  tracksRemoved: number;
  errorCount: number;
  skipped: number;
  skipReasons: ScanSkipCounts;
}

export type ScanWorkerRequest =
  | { type: "start"; scanId: number; full: boolean; prune: boolean; roots: Array<{ id: Id; path: string }> }
  | { type: "cancel" }
  | { type: "artAck"; hash: string; artId: Id | null };

export type ScanWorkerEvent =
  | { type: "progress"; progress: ScanProgress }
  | { type: "art"; hash: string; mime: string; bytes: Uint8Array }
  | { type: "done"; summary: ScanSummary }
  | { type: "failed"; message: string };
