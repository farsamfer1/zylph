/**
 * Folder watcher against real temp directories and real `fs.watch`. Positive assertions poll
 * with `waitFor`; negative assertions need a quiet window (there is no event to await) and use
 * one debounce-length `settle`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFolderWatcher, type FolderWatcher, type WatchRoot } from "../../../src/main/library/watcher";
import { waitFor } from "../../fixtures/harness";

const DEBOUNCE_MS = 120;
const WAIT_MS = 2500;

const dirs: string[] = [];
const watchers: FolderWatcher[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "zylph-watcher-"));
  dirs.push(dir);
  return dir;
}

function makeWatcher(options: Parameters<typeof createFolderWatcher>[0]): FolderWatcher {
  const watcher = createFolderWatcher(options);
  watchers.push(watcher);
  return watcher;
}

/** Negative assertions need a quiet window; positive ones poll with `waitFor` instead. */
function settle(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

afterEach(async () => {
  // Stop first: a live watcher would keep the temp dir busy and the process alive.
  for (const watcher of watchers.splice(0)) watcher.stop();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
});

describe("createFolderWatcher", () => {
  it("start() watches a root and reports one debounced scan request", async () => {
    const root = await tempDir();
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 7, path: root }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    expect(watcher.folders()).toBe(1);

    await writeFile(join(root, "song.mp3"), "bytes");
    await waitFor(() => calls.length > 0, WAIT_MS, "debounced scan request");
    expect(calls[0]).toEqual([7]);
    // One write is one debounce window: no follow-up call once the window has settled.
    await settle(DEBOUNCE_MS * 2);
    expect(calls).toHaveLength(1);
  });

  it("watches nested directories recursively", async () => {
    const root = await tempDir();
    await mkdir(join(root, "album", "disc1"), { recursive: true });
    const calls: number[][] = [];
    const logs: string[] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 2, path: root }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
      log: (line) => logs.push(line),
    });

    await watcher.start();
    if (watcher.folders() === 0) {
      // Environment without recursive fs.watch: the watcher logs once and skips the root
      // instead of rejecting start(); folders() stays truthful, so the test still passes.
      expect(logs.join("\n")).toContain("cannot watch");
      console.warn("recursive fs.watch is unsupported in this environment; skipping the recursive assertion");
      return;
    }
    expect(watcher.folders()).toBe(1);

    await writeFile(join(root, "album", "disc1", "deep.flac"), "bytes");
    await waitFor(() => calls.length > 0, WAIT_MS, "nested change");
    expect(calls[0]).toEqual([2]);
  });

  it("never reports changes under ignorePaths or dot-directories", async () => {
    const root = await tempDir();
    const ignored = join(root, "userData");
    await mkdir(join(ignored, "cache", "art"), { recursive: true });
    await mkdir(join(root, ".trash"), { recursive: true });
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 1, path: root }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      ignorePaths: [ignored],
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    expect(watcher.folders()).toBe(1);

    await writeFile(join(ignored, "cache", "art", "cover.png"), "px");
    await writeFile(join(root, ".trash", "deleted.mp3"), "bytes");
    await settle(DEBOUNCE_MS * 3);
    expect(calls).toEqual([]);

    // A regular file still triggers: proves silence above was filtering, not a dead watcher.
    await writeFile(join(root, "real.mp3"), "bytes");
    await waitFor(() => calls.length > 0, WAIT_MS, "non-ignored change");
    expect(calls[0]).toEqual([1]);
  });

  it("stop() wins over a start() whose roots read is still pending", async () => {
    const root = await tempDir();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const watcher = makeWatcher({
      roots: async () => {
        await gate;
        return [{ id: 1, path: root }];
      },
      requestScan: () => undefined,
      debounceMs: DEBOUNCE_MS,
    });

    const starting = watcher.start();
    watcher.stop();
    release();
    await starting;
    await settle(50);
    expect(watcher.folders()).toBe(0);
  });

  it("restart() closes old watchers and picks up a newly added root", async () => {
    const first = await tempDir();
    const second = await tempDir();
    let currentRoots: WatchRoot[] = [{ id: 1, path: first }];
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => currentRoots,
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    expect(watcher.folders()).toBe(1);

    currentRoots = [
      { id: 1, path: first },
      { id: 2, path: second },
    ];
    await watcher.restart();
    expect(watcher.folders()).toBe(2);

    await writeFile(join(second, "new.mp3"), "bytes");
    await waitFor(() => calls.length > 0, WAIT_MS, "change in the restarted root");
    expect(calls[0]).toEqual([2]);
  });

  it("restart() inside the debounce window does not drop the pending change", async () => {
    const root = await tempDir();
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 5, path: root }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    await writeFile(join(root, "song.mp3"), "bytes");
    await settle(DEBOUNCE_MS / 3); // event arrived, debounce may be armed
    await watcher.restart();
    await waitFor(() => calls.length > 0, WAIT_MS, "scan preserved across restart");
    expect(calls[0]).toEqual([5]);
  });

  it("stop() is idempotent and blocks a scan already inside the debounce window", async () => {
    const root = await tempDir();
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 4, path: root }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    await writeFile(join(root, "late.mp3"), "bytes");
    await settle(DEBOUNCE_MS / 4); // let the event arrive so a timer may be armed
    watcher.stop();
    watcher.stop();
    expect(watcher.folders()).toBe(0);

    await settle(DEBOUNCE_MS * 3);
    expect(calls).toEqual([]);
  });

  it("does not reject start() for a missing root and does not count it", async () => {
    const root = await tempDir();
    const missing = join(root, "not-there");
    const calls: number[][] = [];
    const logs: string[] = [];
    const watcher = makeWatcher({
      roots: async () => [
        { id: 1, path: root },
        { id: 2, path: missing },
      ],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
      log: (line) => logs.push(line),
    });

    await expect(watcher.start()).resolves.toBeUndefined();
    expect(watcher.folders()).toBe(1);
    expect(logs.some((line) => line.includes(missing))).toBe(true);

    await writeFile(join(root, "still-watched.mp3"), "bytes");
    await waitFor(() => calls.length > 0, WAIT_MS, "watched root change");
    expect(calls[0]).toEqual([1]);
  });

  it("watches a single-file root ('Add files') directly", async () => {
    const dir = await tempDir();
    const file = join(dir, "loose.flac");
    await writeFile(file, "audio");
    const calls: number[][] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 9, path: file }],
      requestScan: (rootIds) => {
        calls.push(rootIds);
      },
      debounceMs: DEBOUNCE_MS,
    });

    await watcher.start();
    expect(watcher.folders()).toBe(1);

    await writeFile(file, "audio-more");
    await waitFor(() => calls.length > 0, WAIT_MS, "single-file change");
    expect(calls[0]).toEqual([9]);
  });

  it("logs and swallows requestScan failures", async () => {
    const root = await tempDir();
    const logs: string[] = [];
    const watcher = makeWatcher({
      roots: async () => [{ id: 3, path: root }],
      requestScan: () => Promise.reject(new Error("scan busy")),
      debounceMs: DEBOUNCE_MS,
      log: (line) => logs.push(line),
    });

    await watcher.start();
    await writeFile(join(root, "x.mp3"), "bytes");
    await waitFor(() => logs.some((line) => line.includes("scan busy")), WAIT_MS, "logged requestScan failure");
  });
});
