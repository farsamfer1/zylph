/**
 * Debounced `fs.watch` change detection for scan roots.
 * Directories are watched recursively; a single-file root ("Add files") directly. Events are
 * coalesced per debounce window into one `requestScan(rootIds)` call. No Electron, no DB.
 */
import { promises as fs, watch, type FSWatcher } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";

export interface WatchRoot {
  id: number;
  path: string;
}

export interface FolderWatcherOptions {
  /** Re-read the current scan roots (called on start/restart). */
  roots: () => Promise<WatchRoot[]>;
  /** Called once per debounce window with the ids of the roots that changed. Never throws. */
  requestScan: (rootIds: number[]) => Promise<void> | void;
  /** Absolute paths that must never trigger a scan (userData, art cache). */
  ignorePaths?: readonly string[];
  /** Default 1500 ms. */
  debounceMs?: number;
  log?: (line: string) => void;
}

export interface FolderWatcher {
  start(): Promise<void>;
  /** Re-read roots and rebuild watchers (call after adding/removing a root). */
  restart(): Promise<void>;
  stop(): void;
  /** Number of roots currently watched. */
  folders(): number;
}

const DEFAULT_DEBOUNCE_MS = 1500;

interface LiveWatch {
  id: number;
  path: string;
  isFile: boolean;
  watcher: FSWatcher;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Same containment semantics as `walk.ts`'s `isIgnored`. */
function isIgnored(target: string, ignorePaths: readonly string[]): boolean {
  const resolved = resolve(target);
  return ignorePaths.some((ignored) => {
    const rel = relative(ignored, resolved);
    return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`) && !rel.includes(`..${sep}`));
  });
}

export function createFolderWatcher(options: FolderWatcherOptions): FolderWatcher {
  const ignorePaths = (options.ignorePaths ?? []).map((path) => resolve(path));
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const live = new Map<number, LiveWatch>();
  const changed = new Set<number>();
  const reported = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = true;
  let pending: Promise<void> = Promise.resolve();
  /** Bumped by start/restart and stop: a rebuild queued before stop() must become a no-op. */
  let generation = 0;

  // A broken logger must never break watching.
  const log = (line: string): void => { try { options.log?.(line); } catch { /* ignore */ } };
  const logOnce = (key: string, line: string): void => {
    if (reported.has(key)) return;
    reported.add(key);
    log(line);
  };
  const clearTimer = (): void => { if (timer !== null) clearTimeout(timer); timer = null; };
  const failScan = (error: unknown): void => log(`watcher: requestScan failed: ${describe(error)}`);
  /** The debounce window: one `requestScan` for the roots collected since it was armed. */
  const flush = (): void => {
    timer = null;
    if (stopped || changed.size === 0) return; // stop() wins even over an armed timer
    const rootIds = [...changed];
    changed.clear();
    try {
      void Promise.resolve(options.requestScan(rootIds)).catch(failScan);
    } catch (error) {
      failScan(error);
    }
  };

  const schedule = (rootId: number): void => {
    if (stopped) return;
    changed.add(rootId);
    clearTimer();
    timer = setTimeout(flush, debounceMs);
  };
  const handleEvent = (root: LiveWatch, filename: string | Buffer | null): void => {
    const name = typeof filename === "string" ? filename : filename?.toString() ?? null;
    if (root.isFile) {
      // fs.watch on a file reports its basename; null means "it changed" on some platforms.
      if (name !== null && name !== basename(root.path)) return;
      schedule(root.id);
      return;
    }
    // A null filename on a recursive watch is a "something changed" burst: never drop it.
    if (name === null || name === "") {
      schedule(root.id);
      return;
    }
    // Dot segments are never walked, so changes below them are never scan-relevant.
    if (name.split(sep).some((segment) => segment.startsWith("."))) return;
    if (isIgnored(resolve(root.path, name), ignorePaths)) return;
    schedule(root.id);
  };

  const closeAll = (): void => {
    for (const root of live.values()) try { root.watcher.close(); } catch { /* already closed */ }
    live.clear();
  };

  /** Watch one root; any failure is logged once and swallowed so the others still start. */
  const watchRoot = async (root: WatchRoot): Promise<void> => {
    if (stopped) return;
    const target = resolve(root.path);
    if (isIgnored(target, ignorePaths)) return;
    let isFile = false;
    try {
      isFile = (await fs.stat(target)).isFile();
    } catch {
      logOnce(`missing:${target}`, `watcher: root is unavailable, skipping: ${target}`);
      return;
    }
    if (stopped) return;
    let entry: LiveWatch | null = null;
    try {
      const watcher = watch(target, { recursive: !isFile }, (_event, filename) => {
        if (entry !== null) handleEvent(entry, filename);
      });
      entry = { id: root.id, path: target, isFile, watcher };
      // watch() can also fail asynchronously (ENOSPC/EPERM); an unhandled "error" would crash.
      watcher.on("error", (error) => {
        logOnce(`error:${target}`, `watcher: stopped watching ${target}: ${describe(error)}`);
        try { watcher.close(); } catch { /* already closed */ }
        if (live.get(root.id)?.watcher === watcher) live.delete(root.id);
      });
      live.set(root.id, entry);
    } catch (error) {
      logOnce(`watch:${target}`, `watcher: cannot watch ${target}: ${describe(error)}`);
    }
  };
  /** Close everything, re-read roots, watch what exists. Never rejects. */
  const rebuild = async (run: number): Promise<void> => {
    // A start() that was queued before stop() must not revive the watcher.
    if (run !== generation) return;
    closeAll();
    clearTimer();
    // Keep `changed`: a restart (root add/remove) inside the debounce window must not
    // drop a pending change. It is re-armed below once watching is rebuilt.
    stopped = false;
    const roots = await options.roots().catch((error: unknown) => {
      log(`watcher: cannot read scan roots: ${describe(error)}`);
      return [] as WatchRoot[];
    });
    if (run !== generation) return; // stop() won the race during the roots read
    // watchRoot() swallows its own failures, so one bad root never fails start()/restart().
    await Promise.all(roots.map((root) => watchRoot(root))).catch(() => undefined);
    if (!stopped && changed.size > 0) {
      clearTimer();
      timer = setTimeout(flush, debounceMs);
    }
  };
  const start = (): Promise<void> => {
    // Serialize rebuilds so a restart during a slow root read cannot leak old watchers.
    const run = (generation += 1);
    pending = pending.then(
      () => rebuild(run),
      () => rebuild(run),
    );
    return pending;
  };

  return {
    start,
    restart: start,
    stop: () => {
      generation += 1;
      stopped = true;
      clearTimer();
      changed.clear();
      closeAll();
    },
    folders: () => live.size,
  };
}
