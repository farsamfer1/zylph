import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkFtsIntegrity, SCHEMA_VERSION } from "../../../src/main/db/migrate";
import { openDatabase } from "../../../src/main/db/open";
import { listAlbums } from "../../../src/main/db/queries/albums";
import { Scanner } from "../../../src/main/library/scanner";
import type { ScanProgress } from "../../../src/shared/types/scan";
import {
  buildWorkerBundles,
  createBundledWorkerFactory,
  createTempWorkspace,
  seedScanRoot,
  spawnCrashScan,
  waitFor,
  type TempWorkspace,
  type WorkerBundles,
} from "../../fixtures/harness";
import { makeFixtureLibrary, removeFixtureLibrary, type FixtureLibrary } from "../../fixtures/makeLibrary";

let bundles: WorkerBundles;
const workspaces: TempWorkspace[] = [];
const libraries: FixtureLibrary[] = [];

beforeAll(async () => {
  bundles = await buildWorkerBundles();
}, 120_000);

afterAll(async () => {
  for (const library of libraries) await removeFixtureLibrary(library);
  for (const workspace of workspaces) await workspace.cleanup();
});

interface FreshLibrary {
  workspace: TempWorkspace;
  library: FixtureLibrary;
}

async function freshLibrary(
  count?: number,
  options: { durationSeconds?: number; includeJunk?: boolean } = {},
): Promise<FreshLibrary> {
  const workspace = await createTempWorkspace();
  workspaces.push(workspace);
  const library = await makeFixtureLibrary({
    root: join(workspace.root, "music"),
    count,
    durationSeconds: options.durationSeconds,
    includeJunk: options.includeJunk,
  });
  libraries.push(library);
  seedScanRoot(workspace.dbPath, library.root);
  return { workspace, library };
}

describe("scan pipeline in a real worker_thread", () => {
  it("runs the documented protocol: progress, art ack, done", async () => {
    const { workspace, library } = await freshLibrary();
    const scanner = new Scanner({
      dbPath: workspace.dbPath,
      artCacheDir: workspace.artCacheDir,
      workerFactory: createBundledWorkerFactory(bundles.scanWorker),
      ignorePaths: [workspace.userDataDir],
    });
    try {
      const progress: ScanProgress[] = [];
      scanner.onProgress((event) => progress.push(event));
      const summary = await scanner.run({ full: true });
      expect(summary.state).toBe("done");
      expect(summary.tracksAdded).toBe(library.expected.trackCount);
      expect(summary.skipped).toBe(7);
      expect(progress.length).toBeGreaterThan(0);
      expect(progress.at(-1)?.stage).toBe("done");

      const db = scanner.getDatabase();
      // Art files were written by the main process after the worker posted the bytes.
      expect(db.prepare<{ id: number }>("SELECT id FROM art ORDER BY id").all()).toHaveLength(2);
      const albums = listAlbums(db, { offset: 0, limit: 100 }).items;
      // Three albums promote art: two share the same hash, one has the second picture.
      expect(albums.filter((album) => album.artId !== null)).toHaveLength(3);
      expect(new Set(albums.map((album) => album.artId).filter((artId) => artId !== null)).size).toBe(2);
      expect(scanner.getStatus().state).toBe("idle");
      checkFtsIntegrity(db);
    } finally {
      scanner.close();
    }
  }, 120_000);

  it("cancels a worker-thread scan and leaves a valid index", async () => {
    const { workspace } = await freshLibrary(600, { durationSeconds: 0.03, includeJunk: false });
    const scanner = new Scanner({
      dbPath: workspace.dbPath,
      artCacheDir: workspace.artCacheDir,
      workerFactory: createBundledWorkerFactory(bundles.scanWorker),
      batchSize: 25,
    });
    try {
      let requested = false;
      scanner.onProgress((event) => {
        if (!requested && event.filesProcessed >= 100) {
          requested = true;
          scanner.cancel();
        }
      });
      const summary = await scanner.run({ full: true });
      expect(summary.state).toBe("cancelled");
      const db = openDatabase({ path: workspace.dbPath });
      try {
        expect(db.prepare<{ integrity_check: string }>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
        const count = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks").get()?.count as number;
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThan(600);
        // Cancellation flushes the in-flight batch before exiting, so no row is half-written.
        expect(db.prepare<{ count: number }>("SELECT count(DISTINCT path) AS count FROM tracks").get()?.count).toBe(
          count,
        );
        expect(db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks WHERE title = ''").get()?.count).toBe(
          0,
        );
        checkFtsIntegrity(db);
      } finally {
        db.close();
      }
    } finally {
      scanner.close();
    }
  }, 120_000);
});

describe("process killed mid-scan (WAL recovery)", () => {
  it("leaves a readable database with no partial rows", async () => {
    const { workspace } = await freshLibrary(2000, { durationSeconds: 0.02, includeJunk: false });
    const library = libraries.at(-1) as FixtureLibrary;
    const batchSize = 25;
    const child = spawnCrashScan(bundles.crashScan, {
      ZYLP_CHILD_DB: workspace.dbPath,
      ZYLP_CHILD_ROOT: library.root,
      ZYLP_CHILD_USERDATA: workspace.userDataDir,
      ZYLP_CHILD_CACHE: workspace.artCacheDir,
      ZYLP_CHILD_BATCH: String(batchSize),
    });
    const poller = openDatabase({ path: workspace.dbPath, readonly: true });
    try {
      await waitFor(
        () => {
          const row = poller.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks").get();
          return (row?.count ?? 0) >= 250;
        },
        90_000,
        "the child scan to commit its first batches",
        10,
      );
      child.kill("SIGKILL");
      const exit = await child.waitForExit();
      expect(exit.signal).toBe("SIGKILL");
    } finally {
      poller.close();
      child.kill("SIGKILL");
    }

    const db = openDatabase({ path: workspace.dbPath });
    try {
      expect(db.prepare<{ integrity_check: string }>("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      expect(db.prepare<{ user_version: number }>("PRAGMA user_version").get()?.user_version).toBe(
        SCHEMA_VERSION,
      );
      const count = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks").get()?.count as number;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(2000);
      // Only whole committed batches survive: a transaction is atomic across SIGKILL.
      expect(count % batchSize).toBe(0);
      expect(db.prepare<{ count: number }>("SELECT count(DISTINCT path) AS count FROM tracks").get()?.count).toBe(count);
      expect(
        db
          .prepare<{ count: number }>(
            "SELECT count(*) AS count FROM tracks WHERE title = '' OR duration_ms <= 0 OR path = ''",
          )
          .get()?.count,
      ).toBe(0);
      checkFtsIntegrity(db);
      const ftsCount = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks_fts").get()?.count as number;
      expect(ftsCount).toBe(count);
    } finally {
      db.close();
    }
  }, 180_000);
});
