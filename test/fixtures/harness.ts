/**
 * Shared test harness: temp workspaces, DB seeding, percentiles, and the Vite-built bundles
 * used for the real worker-thread test and the process-kill (WAL recovery) test.
 *
 * The bundles exist because Vitest transforms TS on the fly, but a `worker_thread` entry and
 * a SIGKILL-able child process need real `.mjs` files. They are built with Vite's programmatic
 * API exactly like the app build (so `./schema.sql?raw` resolves the same way) into a
 * gitignored scratch directory under `node_modules/` so module resolution paths match.
 */
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { openDatabase, type DatabaseHandle } from "../../src/main/db/open";
import { migrate } from "../../src/main/db/migrate";
import { addRoot } from "../../src/main/db/queries/roots";
import type { ScanWorkerData } from "../../src/main/library/scanWorker";

const PROJECT_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
/** Scratch dir inside node_modules so the bundles resolve the project's dependencies. */
export const BUNDLE_DIR = join(PROJECT_ROOT, "node_modules", ".tmp-zylph-tests");

export interface TempWorkspace {
  root: string;
  userDataDir: string;
  dbPath: string;
  artCacheDir: string;
  cleanup(): Promise<void>;
}

export async function createTempWorkspace(prefix = "zylph-test-"): Promise<TempWorkspace> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const userDataDir = join(root, "userData");
  return {
    root,
    userDataDir,
    dbPath: join(userDataDir, "zylph.db"),
    artCacheDir: join(userDataDir, "cache", "art"),
    async cleanup(): Promise<void> {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

/** Opens (and migrates) the app's database connection for assertions. */
export function openTestDatabase(dbPath: string, driver?: "better-sqlite3" | "node:sqlite"): DatabaseHandle {
  const db = openDatabase({ path: dbPath, driver });
  migrate(db);
  return db;
}

/** Creates the schema and registers one scan root; closes the connection. */
export function seedScanRoot(dbPath: string, rootPath: string, now = Date.now()): void {
  const db = openTestDatabase(dbPath);
  addRoot(db, rootPath, now);
  db.close();
}

/** Nearest-rank percentile (0-100) of an unsorted sample. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

export interface WorkerBundles {
  scanWorker: string;
  crashScan: string;
}

let bundlePromise: Promise<WorkerBundles> | null = null;

/**
 * Builds the two runnable `.mjs` bundles (cached per process):
 * - `scanWorker.mjs` — the worker_thread entry (`?nodeWorker` equivalent);
 * - `crashScan.mjs` — a scan runner the crash test can SIGKILL mid-scan.
 */
export function buildWorkerBundles(): Promise<WorkerBundles> {
  if (bundlePromise) return bundlePromise;
  bundlePromise = (async (): Promise<WorkerBundles> => {
    const { build } = await import("vite");
    await build({
      configFile: false,
      root: PROJECT_ROOT,
      logLevel: "silent",
      build: {
        ssr: true,
        outDir: BUNDLE_DIR,
        emptyOutDir: true,
        target: "node22",
        minify: false,
        rollupOptions: {
          input: {
            scanWorker: join(PROJECT_ROOT, "src/main/library/scanWorker.ts"),
            crashScan: join(PROJECT_ROOT, "test/fixtures/crashScanEntry.ts"),
          },
          external: ["better-sqlite3", "music-metadata"],
          output: { format: "esm", entryFileNames: "[name].mjs" },
        },
      },
    });
    return {
      scanWorker: join(BUNDLE_DIR, "scanWorker.mjs"),
      crashScan: join(BUNDLE_DIR, "crashScan.mjs"),
    };
  })();
  return bundlePromise;
}

/** Real `worker_threads` factory for the bundled pipeline (mirrors nodeWorkerHost.ts). */
export function createBundledWorkerFactory(bundlePath: string) {
  return (data: ScanWorkerData): Worker => new Worker(bundlePath, { workerData: data });
}

export interface ChildHandle {
  pid: number;
  kill(signal?: NodeJS.Signals): boolean;
  waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output(): string;
}

/** Spawns the bundled crash-scan child process (stdout captured for diagnostics). */
export function spawnCrashScan(bundlePath: string, env: Record<string, string>): ChildHandle {
  const child = execFile(process.execPath, [bundlePath], {
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  let stdout = "";
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  return {
    pid: child.pid ?? -1,
    kill: (signal?: NodeJS.Signals) => child.kill(signal ?? "SIGKILL"),
    waitForExit: () =>
      new Promise((resolveExit) => {
        child.once("exit", (code, signal) => resolveExit({ code, signal }));
      }),
    output: () => stdout,
  };
}

/** Polls `predicate` until it returns true or the timeout expires. */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, intervalMs));
  }
}
