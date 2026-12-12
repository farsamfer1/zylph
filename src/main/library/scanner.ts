/**
 * Main-process side of scanning: owns the worker lifecycle,
 * the main SQLite connection, art-cache writes, progress coalescing, cancellation and the
 * finalize step (`meta.last_scan_*`, orphan art pruning).
 *
 * The heavy lifting happens in `scanWorker.ts`. When a `workerFactory` is supplied (the app
 * passes electron-vite's `?nodeWorker` factory) the pipeline runs in a real `worker_thread`;
 * without one it runs in-process through the exact same event protocol, which is how the
 * Vitest suite drives it.
 */
import { existsSync } from "node:fs";
import type {
  ScanProgress,
  ScanRoot,
  ScanRequest,
  ScanRunState,
  ScanStatus,
  ScanSummary,
  ScanWorkerEvent,
  ScanWorkerRequest,
} from "../../shared/types/scan";
import { migrate } from "../db/migrate";
import { openDatabase, type DatabaseHandle } from "../db/open";
import { deleteUnreferencedArtRows, insertArtRow } from "../db/queries/scanWrite";
import { getRootsForScan, listRoots } from "../db/queries/roots";
import { nextScanGeneration, readScanSummary, writeScanSummary } from "../db/queries/scan";
import { ArtCache, type ArtProcessor } from "./artSink";
import {
  DEFAULT_BATCH_SIZE,
  openScanDatabase,
  runScanPipeline,
  type ScanWorkerChannel,
  type ScanWorkerData,
  type StartMessage,
} from "./scanWorker";

/** Subset of `node:worker_threads`.Worker the scanner uses; keeps tests free of real threads. */
export interface ScanWorkerLike {
  postMessage(value: unknown): void;
  on(event: "message" | "error" | "exit", listener: (...args: unknown[]) => void): unknown;
  terminate(): unknown;
}

export type ScanWorkerFactory = (data: ScanWorkerData) => ScanWorkerLike;

export type ScannerErrorCode = "SCAN_IN_PROGRESS" | "INVALID_REQUEST" | "INTERNAL";

export class ScannerError extends Error {
  readonly code: ScannerErrorCode;

  constructor(code: ScannerErrorCode, message: string) {
    super(message);
    this.name = "ScannerError";
    this.code = code;
  }
}

export interface ScannerOptions {
  /** `<userData>/zylph.db` (tests pass a temp dir). */
  dbPath: string;
  /** `<userData>/cache/art`. */
  artCacheDir: string;
  /** electron-vite `?nodeWorker` factory; omitted in unit tests (in-process runner). */
  workerFactory?: ScanWorkerFactory;
  /** Encoding/resize hook for embedded art; defaults to pass-through. */
  artProcessor?: ArtProcessor;
  /** Tracks per transaction, default 250. */
  batchSize?: number;
  /** Absolute paths excluded from walking (userData, cache). */
  ignorePaths?: string[];
  /** Coalescing window for `scan.progress`, default 100 ms. */
  progressIntervalMs?: number;
  now?: () => number;
}

interface Runner {
  send(message: ScanWorkerRequest): void;
  close(): void;
}

export class Scanner {
  readonly dbPath: string;
  readonly artCacheDir: string;
  private readonly batchSize: number;
  private readonly ignorePaths: string[];
  private readonly workerFactory?: ScanWorkerFactory;
  private readonly progressIntervalMs: number;
  private readonly now: () => number;
  private readonly artCache: ArtCache;
  private db: DatabaseHandle | null = null;
  private state: ScanRunState = "idle";
  private scanId = 0;
  private startedAt: number | null = null;
  private full = false;
  private currentRootIds: number[] = [];
  private lastSummary: ScanSummary | null = null;
  private lastError: string | null = null;
  private runner: Runner | null = null;
  private lastProgress: ScanProgress | null = null;
  private lastEmitAt = 0;
  private readonly progressHandlers = new Set<(progress: ScanProgress) => void>();
  private idleResolve: ((summary: ScanSummary) => void) | null = null;
  private idleReject: ((error: Error) => void) | null = null;
  private idlePromise: Promise<ScanSummary> | null = null;
  /**
   * Identity of the current run. A scan can legitimately start before the previous one has
   * finished tearing down (the queued watch scan starts from the terminal progress event), so
   * every late event, teardown and resolution has to prove it still belongs to the live run.
   */
  private runToken = 0;

  constructor(options: ScannerOptions) {
    this.dbPath = options.dbPath;
    this.artCacheDir = options.artCacheDir;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.ignorePaths = options.ignorePaths ?? [];
    this.workerFactory = options.workerFactory;
    this.progressIntervalMs = options.progressIntervalMs ?? 100;
    this.now = options.now ?? (() => Date.now());
    this.artCache = new ArtCache({ dir: options.artCacheDir, processor: options.artProcessor, now: this.now });
  }

  /** Subscription for the IPC layer; returns an unsubscribe function. */
  onProgress(handler: (progress: ScanProgress) => void): () => void {
    this.progressHandlers.add(handler);
    return () => {
      this.progressHandlers.delete(handler);
    };
  }

  getStatus(): ScanStatus {
    if (this.lastSummary === null && this.state === "idle") {
      // The summary persists in `meta`; load it lazily so a fresh process reports it.
      try {
        this.lastSummary = readScanSummary(this.getDatabase());
      } catch {
        /* database not available yet: report "no scan yet" */
      }
    }
    return {
      state: this.state,
      scanId: this.scanId,
      startedAt: this.startedAt,
      rootIds: this.currentRootIds,
      full: this.full,
      lastSummary: this.lastSummary,
      lastError: this.lastError,
    };
  }

  /** Opens the main connection on first use and applies migrations. */
  getDatabase(): DatabaseHandle {
    if (this.db) return this.db;
    const db = openDatabase({ path: this.dbPath });
    migrate(db);
    this.db = db;
    this.lastSummary = readScanSummary(db);
    return db;
  }

  listRoots(): ScanRoot[] {
    return listRoots(this.getDatabase());
  }

  /**
   * Starts a scan and returns immediately (`scan.start` must not block).
   * Throws `ScannerError('SCAN_IN_PROGRESS')` when one is already running.
   */
  start(request: ScanRequest = {}): ScanStatus {
    if (this.state !== "idle") {
      throw new ScannerError("SCAN_IN_PROGRESS", "a scan is already running");
    }
    const db = this.getDatabase();
    // Unavailable roots are excluded here too, not just by the callers that remember to
    // filter: an unspecified scan (e.g. the drop-to-add path) must never walk a missing
    // drive as an empty folder and prune its whole library to missing.
    const roots = getRootsForScan(db, request.rootIds).filter((root) => existsSync(root.path));
    if (roots.length === 0) {
      throw new ScannerError("INVALID_REQUEST", "no scan roots are configured");
    }
    const scanId = db.transaction(() => nextScanGeneration(db));
    this.scanId = scanId;
    this.startedAt = this.now();
    this.full = request.full === true;
    this.currentRootIds = roots.map((root) => root.id);
    this.state = "running";
    this.lastError = null;
    this.lastProgress = null;
    this.lastEmitAt = 0;
    this.idlePromise = new Promise<ScanSummary>((resolve, reject) => {
      this.idleResolve = resolve;
      this.idleReject = reject;
    });
    // Nobody may be awaiting yet; never surface an unhandled rejection for a failed scan.
    this.idlePromise.catch(() => {});

    const workerData: ScanWorkerData = {
      dbPath: this.dbPath,
      batchSize: this.batchSize,
      ignorePaths: this.ignorePaths,
    };
    const startMessage: StartMessage = {
      type: "start",
      scanId,
      full: this.full,
      prune: this.full || request.reconcile === true,
      roots: roots.map((root) => ({ id: root.id, path: root.path })),
    };
    const token = (this.runToken += 1);
    try {
      this.runner = this.workerFactory
        ? this.createWorkerRunner(this.workerFactory(workerData), startMessage, token)
        : this.createInProcessRunner(workerData, startMessage, token);
    } catch (error) {
      // Worker creation failed before any run started: hand the slot back instead of
      // wedging the scanner in "running" for the rest of the session.
      this.state = "idle";
      this.runner = null;
      this.idleResolve = null;
      this.idleReject = null;
      this.idlePromise = null;
      throw error;
    }
    return this.getStatus();
  }

  /** Requests cancellation; the worker commits its in-flight batch and skips prune. */
  cancel(): ScanStatus {
    if (this.state === "running") {
      this.state = "cancelling";
      this.runner?.send({ type: "cancel" });
    }
    return this.getStatus();
  }

  /** Resolves with the summary of the current/next finished scan. */
  async waitForIdle(): Promise<ScanSummary> {
    if (this.state === "idle" && this.lastSummary && !this.idlePromise) return this.lastSummary;
    if (!this.idlePromise) throw new ScannerError("INTERNAL", "no scan is running");
    return this.idlePromise;
  }

  /** Convenience for handlers and tests: start and await completion. */
  async run(request: ScanRequest = {}): Promise<ScanSummary> {
    this.start(request);
    return this.waitForIdle();
  }

  /** Stops the worker and closes the database connection. */
  close(): void {
    this.runner?.close();
    this.runner = null;
    this.db?.close();
    this.db = null;
    this.state = "idle";
  }

  /**
   * Startup sweep: drops cache files with no `art` row that are older than the
   * cutoff. Best effort — failures are swallowed by the cache.
   */
  async sweepArtCache(olderThanMs?: number): Promise<number> {
    const db = this.getDatabase();
    const rows = db.prepare<{ rel_path: string }>("SELECT rel_path FROM art").all();
    return this.artCache.sweepUnreferenced(new Set(rows.map((row) => row.rel_path)), olderThanMs);
  }

  private createWorkerRunner(worker: ScanWorkerLike, startMessage: StartMessage, token: number): Runner {
    // Events from a worker whose run has already been superseded must not touch the live one.
    const current = (): boolean => this.runToken === token;
    worker.on("message", (raw) => {
      if (!current()) return;
      this.handleEvent(raw as ScanWorkerEvent);
    });
    worker.on("error", (error) => {
      if (!current()) return;
      this.fail((error as Error | undefined)?.message ?? "scan worker crashed");
    });
    worker.on("exit", () => {
      if (!current()) return;
      if (this.state !== "idle") this.fail("scan worker exited unexpectedly");
    });
    worker.postMessage(startMessage);
    return {
      send: (message) => worker.postMessage(message),
      close: () => {
        void worker.terminate();
      },
    };
  }

  private createInProcessRunner(
    workerData: ScanWorkerData,
    startMessage: StartMessage,
    token: number,
  ): Runner {
    let cancelRequested = false;
    const channel: ScanWorkerChannel = {
      post: (event) => {
        if (this.runToken !== token) return;
        this.handleEvent(event);
      },
      requestArt: (hash, mime, bytes) => this.handleArtRequest(hash, mime, bytes),
      isCancelled: () => cancelRequested || this.state !== "running",
    };
    void runScanPipeline(workerData, startMessage, channel).catch((error: Error) => {
      if (this.runToken !== token) return;
      this.fail(error?.message ?? "scan failed");
    });
    return {
      send: (message) => {
        if (message.type === "cancel") cancelRequested = true;
      },
      close: () => {
        cancelRequested = true;
      },
    };
  }

  private emitProgress(progress: ScanProgress, force = false): void {
    this.lastProgress = progress;
    const terminal = progress.stage === "done" || progress.stage === "cancelled" || progress.stage === "failed";
    if (!force && !terminal && this.now() - this.lastEmitAt < this.progressIntervalMs) return;
    this.lastEmitAt = this.now();
    for (const handler of this.progressHandlers) {
      try {
        handler(progress);
      } catch {
        // A broken listener must never break the scan.
      }
    }
  }

  private handleEvent(event: ScanWorkerEvent): void {
    switch (event.type) {
      case "progress":
        this.emitProgress(event.progress);
        return;
      case "art":
        void this.handleArtRequest(event.hash, event.mime, event.bytes)
          .catch(() => null)
          .then((artId) => {
            this.runner?.send({ type: "artAck", hash: event.hash, artId });
          });
        return;
      case "done":
        void this.finish(event.summary);
        return;
      case "failed":
        this.fail(event.message);
        return;
      default:
        return;
    }
  }

  /**
   * Main-side art handling: atomic cache write plus the `art` row. A failure returns null so
   * the track is still indexed (without art) instead of aborting the scan.
   */
  private async handleArtRequest(hash: string, mime: string, bytes: Uint8Array): Promise<number | null> {
    const db = this.getDatabase();
    try {
      const stored = await this.artCache.store({ hash, mime, bytes });
      return insertArtRow(db, {
        hash: stored.hash,
        mime: stored.mime,
        width: stored.width,
        height: stored.height,
        byteSize: stored.byteSize,
        relPath: stored.relPath,
        createdAt: this.now(),
      });
    } catch {
      return null;
    }
  }

  private async finish(summary: ScanSummary): Promise<void> {
    const db = this.getDatabase();
    // Capture this run's ends before anything else: the terminal progress event below can
    // start the next scan (the queued watch scan does exactly that), which replaces the
    // idle promise and the runner. Resolving or closing those would kill the new run.
    const runner = this.runner;
    const resolve = this.idleResolve;
    this.lastError = null;
    try {
      db.transaction(() => writeScanSummary(db, summary));
    } catch {
      /* metadata is best effort; the index itself is committed */
    }
    // Delete pruned art rows and their cache files while this run still owns the scanner.
    // A scan started from the terminal event below shares the main-process database and would
    // otherwise race this cleanup (a freshly inserted art row could be deleted before the
    // worker's track references it).
    try {
      const orphaned = db.transaction(() => deleteUnreferencedArtRows(db));
      if (orphaned.length > 0) await this.artCache.remove(orphaned);
    } catch {
      /* best effort */
    }
    this.lastSummary = summary;
    this.state = "idle";
    this.idleResolve = null;
    this.idleReject = null;
    this.idlePromise = null;
    const terminalStage = summary.state === "cancelled" ? "cancelled" : "done";
    this.emitProgress(
      {
        scanId: summary.scanId,
        state: "idle",
        stage: terminalStage,
        currentRootId: this.lastProgress?.currentRootId ?? null,
        filesTotal: summary.filesTotal,
        filesProcessed: summary.filesProcessed,
        tracksAdded: summary.tracksAdded,
        tracksUpdated: summary.tracksUpdated,
        tracksRemoved: summary.tracksRemoved,
        errorCount: summary.errorCount,
        elapsedMs: summary.elapsedMs,
        skipped: summary.skipped,
        skipReasons: summary.skipReasons,
      },
      true,
    );
    // Release this run's worker, but only hand back the slot if no newer scan took it.
    runner?.close();
    if (this.runner === runner) this.runner = null;
    resolve?.(summary);
  }

  private fail(message: string): void {
    if (this.state === "idle") return;
    const runner = this.runner;
    this.state = "idle";
    this.lastError = message;
    const reject = this.idleReject;
    this.idleResolve = null;
    this.idleReject = null;
    this.idlePromise = null;
    this.runner = null;
    // Terminal progress, like finish(): listeners (the watcher's queued follow-up scan)
    // only run from a progress event, and only once the scanner reports idle. Without
    // this a change queued during a failing scan was silently dropped and the queue
    // flag stayed stuck, firing a surprise scan after some later unrelated run.
    this.emitProgress(
      {
        scanId: this.scanId,
        state: "idle",
        stage: "failed",
        currentRootId: this.lastProgress?.currentRootId ?? null,
        filesTotal: this.lastProgress?.filesTotal ?? null,
        filesProcessed: this.lastProgress?.filesProcessed ?? 0,
        tracksAdded: this.lastProgress?.tracksAdded ?? 0,
        tracksUpdated: this.lastProgress?.tracksUpdated ?? 0,
        tracksRemoved: this.lastProgress?.tracksRemoved ?? 0,
        errorCount: (this.lastProgress?.errorCount ?? 0) + 1,
        elapsedMs: this.startedAt === null ? 0 : this.now() - this.startedAt,
        skipped: this.lastProgress?.skipped ?? 0,
        skipReasons: this.lastProgress?.skipReasons ?? {},
      },
      true,
    );
    runner?.close();
    reject?.(new ScannerError("INTERNAL", message));
  }
}

/** Opens a scan connection without a Scanner (helpers/tests). */
export { openScanDatabase };
