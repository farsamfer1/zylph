import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { walkLibrary, type WalkEvent } from "../../../src/main/library/walk";
import { createTempWorkspace } from "../../fixtures/harness";

async function collect(root: string, options: Parameters<typeof walkLibrary>[1] = {}): Promise<WalkEvent[]> {
  const events: WalkEvent[] = [];
  for await (const event of walkLibrary([{ id: 1, path: root }], options)) events.push(event);
  return events;
}

describe("walkLibrary", () => {
  it("yields a single file root directly (Folders → Add files)", async () => {
    const workspace = await createTempWorkspace();
    try {
      const file = join(workspace.root, "loose.flac");
      await writeFile(file, "audio-bytes");
      const events = await collect(file);
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event?.kind).toBe("file");
      if (event?.kind === "file") {
        expect(event.path).toBe(file);
        expect(event.size).toBeGreaterThan(0);
        expect(event.rootId).toBe(1);
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it("reports a missing file root as a skip instead of throwing", async () => {
    const workspace = await createTempWorkspace();
    try {
      const events = await collect(join(workspace.root, "gone.mp3"));
      expect(events).toEqual([{ kind: "skip", rootId: 1, path: expect.stringContaining("gone.mp3"), reason: "unreadable" }]);
    } finally {
      await workspace.cleanup();
    }
  })

  it("yields files in deterministic sorted order and skips dot-directories", async () => {
    const workspace = await createTempWorkspace();
    try {
      const root = join(workspace.root, "music");
      await mkdir(join(root, "b"), { recursive: true });
      await mkdir(join(root, "a", "nested"), { recursive: true });
      await mkdir(join(root, ".hidden"), { recursive: true });
      await writeFile(join(root, "z.wav"), "z");
      await writeFile(join(root, "a", "one.flac"), "1");
      await writeFile(join(root, "a", "nested", "two.mp3"), "2");
      await writeFile(join(root, "b", "three.ogg"), "3");
      await writeFile(join(root, ".hidden", "secret.wav"), "s");
      await writeFile(join(root, ".dotfile.mp3"), "d");

      const events = await collect(root);
      const files = events.filter((event) => event.kind === "file");
      expect(files.map((event) => (event.kind === "file" ? event.path.slice(root.length + 1) : ""))).toEqual([
        "a/nested/two.mp3",
        "a/one.flac",
        "b/three.ogg",
        "z.wav",
      ]);
      for (const event of files) {
        if (event.kind !== "file") continue;
        expect(event.rootId).toBe(1);
        expect(event.size).toBeGreaterThan(0);
        expect(Number.isInteger(event.mtimeMs)).toBe(true);
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it("yields unsupported extensions too (the pipeline counts them) but never directories", async () => {
    const workspace = await createTempWorkspace();
    try {
      const root = join(workspace.root, "music");
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "notes.txt"), "x");
      await writeFile(join(root, "song.wav"), "x");
      const events = await collect(root);
      expect(events.filter((event) => event.kind === "file")).toHaveLength(2);
    } finally {
      await workspace.cleanup();
    }
  });

  it("never follows symlinks (loop guard) and never enters ignored paths", async () => {
    const workspace = await createTempWorkspace();
    try {
      const root = join(workspace.root, "music");
      const ignored = join(workspace.root, "userData");
      await mkdir(join(root, "album"), { recursive: true });
      await mkdir(join(ignored, "cache"), { recursive: true });
      await writeFile(join(root, "album", "real.wav"), "r");
      await writeFile(join(ignored, "cache", "hidden.wav"), "h");
      await writeFile(join(workspace.root, "outside.wav"), "o");
      await symlink(join(root, "album"), join(root, "loop"), "dir").catch(() => undefined);
      await symlink(join(workspace.root, "outside.wav"), join(root, "link.wav")).catch(() => undefined);

      const events = await collect(root, { ignorePaths: [ignored] });
      const paths = events.filter((event) => event.kind === "file").map((event) => event.kind === "file" && event.path);
      expect(paths).toEqual([join(root, "album", "real.wav")]);
      const skipped = events.filter((event) => event.kind === "skip");
      expect(skipped).toHaveLength(0);
    } finally {
      await workspace.cleanup();
    }
  });

  it("reports unreadable directories as skip events and honours cancellation", async () => {
    const workspace = await createTempWorkspace();
    try {
      const root = join(workspace.root, "music");
      const locked = join(root, "locked");
      await mkdir(locked, { recursive: true });
      await writeFile(join(locked, "x.wav"), "x");
      await (await import("node:fs/promises")).chmod(locked, 0o000);
      if (process.getuid?.() === 0) return; // root can read anything
      const events = await collect(root);
      expect(events.some((event) => event.kind === "skip" && event.reason === "unreadable")).toBe(true);
      await (await import("node:fs/promises")).chmod(locked, 0o755);

      let cancelled = false;
      const noEvents: WalkEvent[] = [];
      for await (const event of walkLibrary([{ id: 1, path: root }], { isCancelled: () => cancelled })) {
        noEvents.push(event);
        cancelled = true;
      }
      expect(noEvents.length).toBeLessThanOrEqual(1);
    } finally {
      await workspace.cleanup();
    }
  });

  it("yields nothing for a missing root", async () => {
    const workspace = await createTempWorkspace();
    try {
      const events = await collect(join(workspace.root, "does-not-exist"));
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("skip");
    } finally {
      await workspace.cleanup();
    }
  });
});
