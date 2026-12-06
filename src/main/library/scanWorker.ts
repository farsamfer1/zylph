/**
 * Scan pipeline (`enumerate -> diff -> extract -> upsert -> prune -> finalize`)
 * plus the worker-thread entry point.
 *
 * This module is electron-free: it opens its own SQLite connection (conn #2), writes in
 * batched transactions, and talks to the main process only through `ScanWorkerChannel`
 * (progress, art requests, cancellation). Tests import it directly and drive it with an
 * in-process channel; the packaged app runs it inside a `worker_thread`.
 *
 * The main process never modifies audio files and neither does this pipeline: it is
 * read-only on `fs` for audio, writing only the SQLite index and the art cache.
 */
import { extname } from "node:path";
import { parentPort, workerData as nodeWorkerData } from "node:worker_threads";
import type {
  ScanProgress,
  ScanRunState,
  ScanSkipCounts,
  ScanSkipReason,
  ScanStage,
  ScanSummary,
  ScanWorkerEvent,
  ScanWorkerRequest,
} from "../../shared/types/scan";
import { sha256Hex } from "./artSink";
import { migrate } from "../db/migrate";
import { openDatabase, type DatabaseHandle } from "../db/open";
import { lookupExistingFiles, pruneAndCleanup, stampUnchangedFiles } from "../db/queries/scan";
import { ScanWriter, type ScannedTrackRecord } from "../db/queries/scanWrite";
import { AUDIO_EXTENSION_SET, parseTrackTags, TagParseError } from "./tags";
import { walkLibrary } from "./walk";

/** Options sent once via `workerData` when the worker thread starts. */
export interface ScanWorkerData {
  dbPath: string;
  /** Tracks per write transaction. */
  batchSize?: number;
  /** Absolute paths that must never be walked (userData, art cache). */
  ignorePaths?: string[];
}

export interface StartMessage {
  type: "start";
  scanId: number;
  full: boolean;
  /** Run the prune stage after diff/extract: true for full and reconcile scans. */
  prune: boolean;
  roots: Array<{ id: number; path: string }>;
}

/** Everything the pipeline needs from its transport (worker port or in-process adapter). */
export interface ScanWorkerChannel {
  post(event: ScanWorkerEvent): void;
  requestArt(hash: string, mime: string, bytes: Uint8Array): Promise<number | null>;
  isCancelled(): boolean;
}

export const DEFAULT_BATCH_SIZE = 250;
const PROGRESS_THROTTLE_MS = 50;
const ENUMERATE_PROGRESS_EVERY = 200;

interface Counters {
  filesTotal: number | null;
  filesProcessed: number;
  tracksAdded: number;
  tracksUpdated: number;
  tracksRemoved: number;
  unchanged: number;
  skipped: number;
  errorCount: number;
  skipReasons: ScanSkipCounts;
}

interface ExtractedFile {
  rootId: number;
  record: ScannedTrackRecord;
  isNew: boolean;
}

function emptyCounters(): Counters {
  return {
    filesTotal: null,
    filesProcessed: 0,
    tracksAdded: 0,
    tracksUpdated: 0,
    tracksRemoved: 0,
    unchanged: 0,
    skipped: 0,
    errorCount: 0,
    skipReasons: {},
  };
}

function bumpSkip(counters: Counters, reason: ScanSkipReason): void {
  counters.skipped += 1;
  counters.skipReasons[reason] = (counters.skipReasons[reason] ?? 0) + 1;
  if (reason === "corrupt" || reason === "unreadable" || reason === "zero-duration" || reason === "no-audio") {
    counters.errorCount += 1;
  }
}

/** Opens the scan connection (conn #2) and makes sure the schema exists. */
export function openScanDatabase(dbPath: string): DatabaseHandle {
  const db = openDatabase({ path: dbPath });
  migrate(db);
  return db;
}

/**
 * Runs one scan to completion. Never throws for per-file problems (those are counted);
 * throws only for infrastructure failures, which are reported as a `failed` event by the
 * caller. Emits exactly one terminal event: `done`.
 */
export async function runScanPipeline(
  data: ScanWorkerData,
  start: StartMessage,
  channel: ScanWorkerChannel,
): Promise<void> {
  const now = (): number => Date.now();
  const startedAt = now();
  const counters = emptyCounters();
  const roots = start.roots;
  const rootIds = roots.map((root) => root.id);
  const batchSize = Math.max(1, data.batchSize ?? DEFAULT_BATCH_SIZE);
  let stage: ScanStage = "enumerate";
  let state: ScanRunState = "running";
  let currentRootId: number | null = null;
  let lastEmitAt = 0;
  let db: DatabaseHandle | null = null;

  const buildProgress = (): ScanProgress => ({
    scanId: start.scanId,
    state,
    stage,
    currentRootId,
    filesTotal: counters.filesTotal,
    filesProcessed: counters.filesProcessed,
    tracksAdded: counters.tracksAdded,
    tracksUpdated: counters.tracksUpdated,
    tracksRemoved: counters.tracksRemoved,
    errorCount: counters.errorCount,
    elapsedMs: now() - startedAt,
    skipped: counters.skipped,
    skipReasons: { ...counters.skipReasons },
  });

  const emit = (force = false): void => {
    const at = now();
    if (!force && at - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = at;
    channel.post({ type: "progress", progress: buildProgress() });
  };

  const cancelled = (): boolean => channel.isCancelled();

  const buildSummary = (finalState: "done" | "cancelled"): ScanSummary => {
    const endedAt = now();
    return {
      scanId: start.scanId,
      state: finalState,
      full: start.full,
      rootIds,
      startedAt,
      endedAt,
      elapsedMs: endedAt - startedAt,
      filesTotal: counters.filesTotal ?? counters.filesProcessed,
      filesProcessed: counters.filesProcessed,
      unchanged: counters.unchanged,
      tracksAdded: counters.tracksAdded,
      tracksUpdated: counters.tracksUpdated,
      tracksRemoved: counters.tracksRemoved,
      errorCount: counters.errorCount,
      skipped: counters.skipped,
      skipReasons: { ...counters.skipReasons },
    };
  };

  const finish = (finalState: "done" | "cancelled"): void => {
    stage = finalState === "done" ? "done" : "cancelled";
    state = finalState === "cancelled" ? "cancelling" : "running";
    const summary = buildSummary(finalState);
    channel.post({ type: "progress", progress: buildProgress() });
    channel.post({ type: "done", summary });
  };

  try {
    db = openScanDatabase(data.dbPath);
    const writer = new ScanWriter(db);

    // ---- enumerate ----------------------------------------------------------------
    stage = "enumerate";
    emit(true);
    const files: Array<{ rootId: number; path: string; size: number; mtimeMs: number }> = [];
    for await (const event of walkLibrary(roots, {
      ignorePaths: data.ignorePaths,
      isCancelled: cancelled,
    })) {
      currentRootId = event.rootId;
      if (event.kind === "skip") {
        bumpSkip(counters, "unreadable");
        emit();
        continue;
      }
      const extension = extname(event.path).toLowerCase();
      if (!AUDIO_EXTENSION_SET.has(extension)) {
        // Counted, not silently dropped.
        bumpSkip(counters, "unsupported-extension");
        emit();
        continue;
      }
      files.push({ rootId: event.rootId, path: event.path, size: event.size, mtimeMs: event.mtimeMs });
      if (files.length % ENUMERATE_PROGRESS_EVERY === 0) emit();
    }
    counters.filesTotal = files.length;
    if (cancelled()) {
      finish("cancelled");
      return;
    }

    // ---- diff ---------------------------------------------------------------------
    stage = "diff";
    emit(true);
    const existing = lookupExistingFiles(
      db,
      files.map((file) => file.path),
    );
    const toExtract: Array<{ file: (typeof files)[number]; isNew: boolean }> = [];
    const unchanged: string[] = [];
    for (const file of files) {
      const previous = existing.get(file.path);
      if (!start.full && previous && previous.file_size === file.size && previous.file_mtime === file.mtimeMs) {
        unchanged.push(file.path);
      } else {
        toExtract.push({ file, isNew: previous === undefined });
      }
    }
    counters.unchanged = unchanged.length;
    if (unchanged.length > 0) {
      db.transaction(() => {
        stampUnchangedFiles(db as DatabaseHandle, start.scanId, unchanged);
      });
    }
    emit(true);
    if (cancelled()) {
      finish("cancelled");
      return;
    }

    // ---- extract + upsert ---------------------------------------------------------
    stage = "extract";
    emit(true);
    const artIds = new Map<string, Promise<number | null>>();
    const buffer: ExtractedFile[] = [];
    let bufferNew = 0;

    const flush = (): void => {
      if (buffer.length === 0) return;
      const lastRoot = buffer[buffer.length - 1]?.rootId;
      if (lastRoot !== undefined) currentRootId = lastRoot;
      const current = buffer.splice(0, buffer.length);
      const addedInBatch = bufferNew;
      bufferNew = 0;
      const connection = db as DatabaseHandle;
      const at = now();
      connection.transaction(() => {
        for (const entry of current) writer.writeTrack(entry.record, start.scanId, at);
      });
      counters.tracksAdded += addedInBatch;
      counters.tracksUpdated += current.length - addedInBatch;
      emit();
    };

    const requestArt = (hash: string, mime: string, bytes: Uint8Array): Promise<number | null> => {
      const pending = artIds.get(hash);
      if (pending) return pending;
      const created = channel.requestArt(hash, mime, bytes);
      artIds.set(hash, created);
      return created;
    };

    for (const entry of toExtract) {
      if (cancelled()) {
        flush();
        finish("cancelled");
        return;
      }
      let tags;
      try {
        tags = await parseTrackTags(entry.file.path);
      } catch (error) {
        bumpSkip(counters, error instanceof TagParseError ? error.reason : "corrupt");
        counters.filesProcessed += 1;
        emit();
        continue;
      }
      let artId: number | null = null;
      let artHash: string | null = null;
      if (tags.picture) {
        artHash = sha256Hex(tags.picture.bytes);
        artId = await requestArt(artHash, tags.picture.mime, tags.picture.bytes);
        // If art handling failed the track is still indexed, just without art.
      }
      buffer.push({
        rootId: entry.file.rootId,
        isNew: entry.isNew,
        record: {
          rootId: entry.file.rootId,
          path: entry.file.path,
          fileSize: entry.file.size,
          fileMtime: entry.file.mtimeMs,
          title: tags.title,
          titleSort: tags.titleSort,
          artistName: tags.artistName,
          albumTitle: tags.albumTitle,
          albumArtistName: tags.albumArtistName,
          trackNo: tags.trackNo,
          discNo: tags.discNo,
          year: tags.year,
          durationMs: tags.durationMs,
          codec: tags.codec,
          bitrateKbps: tags.bitrateKbps,
          sampleRate: tags.sampleRate,
          channels: tags.channels,
          bitDepth: tags.bitDepth,
          isLossless: tags.isLossless,
          gainTrackDb: tags.gainTrackDb,
          gainAlbumDb: tags.gainAlbumDb,
          artId,
          artHash,
        },
      });
      if (entry.isNew) bufferNew += 1;
      counters.filesProcessed += 1;
      if (buffer.length >= batchSize) flush();
      else emit();
    }
    flush();

    if (cancelled()) {
      finish("cancelled");
      return;
    }

    // ---- prune --------------------------------------------------------------------
    stage = "prune";
    emit(true);
    if (start.prune) {
      // `art: false`: the cache files live next to the main process, which deletes the
      // unreferenced rows after the scan and unlinks the paths it gets back.
      const cleanup = db.transaction(() =>
        pruneAndCleanup(db as DatabaseHandle, rootIds, start.scanId, { art: false }),
      );
      counters.tracksRemoved = cleanup.tracksRemoved;
    }
    emit(true);

    // ---- finalize -----------------------------------------------------------------
    stage = "finalize";
    emit(true);
    finish("done");
  } catch (error) {
    channel.post({ type: "failed", message: (error as Error).message || "scan failed" });
  } finally {
    db?.close();
  }
}

/** Minimal message port surface shared by `parentPort` and test doubles. */
export interface WorkerPort {
  postMessage(value: unknown): void;
  on(event: "message", listener: (value: unknown) => void): unknown;
}

/**
 * Worker-side protocol server: `start` runs the pipeline, `cancel` flips the flag, `artAck`
 * resolves the pending art request. Exported so tests can drive the protocol directly.
 */
export function startScanWorkerServer(port: WorkerPort, data: ScanWorkerData): void {
  let cancelRequested = false;
  let started = false;
  const pendingArt = new Map<string, (artId: number | null) => void>();

  const channel: ScanWorkerChannel = {
    post: (event) => port.postMessage(event),
    requestArt: (hash, mime, bytes) =>
      new Promise<number | null>((resolve) => {
        pendingArt.set(hash, resolve);
        port.postMessage({ type: "art", hash, mime, bytes } satisfies ScanWorkerEvent);
      }),
    isCancelled: () => cancelRequested,
  };

  port.on("message", (raw) => {
    const message = raw as ScanWorkerRequest;
    if (!message || typeof message !== "object") return;
    if (message.type === "cancel") {
      cancelRequested = true;
      return;
    }
    if (message.type === "artAck") {
      const resolve = pendingArt.get(message.hash);
      if (resolve) {
        pendingArt.delete(message.hash);
        resolve(message.artId);
      }
      return;
    }
    if (message.type === "start") {
      if (started) {
        port.postMessage({ type: "failed", message: "worker already started" } satisfies ScanWorkerEvent);
        return;
      }
      started = true;
      void runScanPipeline(data, message, channel);
    }
  });
}

/** True when this module is executing inside a real worker thread. */
export function runningInWorkerThread(): boolean {
  return typeof parentPort !== "undefined" && parentPort !== null;
}

// Worker-thread entry: electron-vite emits this module as a separate `?nodeWorker` chunk and
// starts it with `workerData`. In the main thread (tests) this block is inert.
if (runningInWorkerThread()) {
  const data = nodeWorkerData as ScanWorkerData | undefined;
  if (data && typeof data.dbPath === "string") {
    startScanWorkerServer(parentPort as unknown as WorkerPort, data);
  }
}
