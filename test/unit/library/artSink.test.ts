import { mkdir, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ArtCache,
  extensionForMime,
  passThroughArtProcessor,
  readImageDimensions,
  sha256Hex,
} from "../../../src/main/library/artSink";
import { createTempWorkspace } from "../../fixtures/harness";
import { TINY_ART_JPEG, TINY_ART_JPEG_B } from "../../fixtures/makeLibrary";

describe("art cache helpers", () => {
  it("hashes content with sha256 and maps mime types to extensions", () => {
    expect(sha256Hex(new Uint8Array([1, 2, 3]))).toBe(
      "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    );
    expect(extensionForMime("image/jpeg")).toBe("jpg");
    expect(extensionForMime("image/png")).toBe("png");
    expect(extensionForMime("application/octet-stream")).toBe("bin");
  });

  it("reads PNG and JPEG dimensions from the header", () => {
    expect(readImageDimensions(TINY_ART_JPEG)).toEqual({ width: 2, height: 2 });
    expect(readImageDimensions(TINY_ART_JPEG_B)).toEqual({ width: 1, height: 1 });
    const notAnImage = new Uint8Array([0, 1, 2, 3]);
    expect(readImageDimensions(notAnImage)).toEqual({ width: 0, height: 0 });
  });

  it("pass-through processor preserves bytes and mime", async () => {
    const image = await passThroughArtProcessor({ bytes: TINY_ART_JPEG, mime: "image/jpeg", hash: "h" });
    expect(image.bytes).toBe(TINY_ART_JPEG);
    expect(image.mime).toBe("image/jpeg");
    expect(image.width).toBe(2);
  });
});

describe("ArtCache", () => {
  it("writes atomically into a sharded content-addressed path and dedupes", async () => {
    const workspace = await createTempWorkspace();
    try {
      const cache = new ArtCache({ dir: join(workspace.userDataDir, "cache", "art") });
      const first = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      expect(first.reused).toBe(false);
      expect(first.hash).toBe(sha256Hex(TINY_ART_JPEG));
      expect(first.relPath).toMatch(/^[0-9a-f]{2}\/[0-9a-f]{64}\.jpg$/);
      expect(first.relPath.startsWith(first.hash.slice(0, 2))).toBe(true);
      const stored = await stat(first.absolutePath);
      expect(stored.size).toBe(TINY_ART_JPEG.byteLength);

      const second = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      expect(second.reused).toBe(true);
      expect(second.relPath).toBe(first.relPath);
      expect(cache.writeCount()).toBe(1);

      const tmpContents = await readdir(cache.tmpDir()).catch(() => []);
      expect(tmpContents).toEqual([]);
      const onDisk = await readdir(join(cache.dir, first.hash.slice(0, 2)));
      expect(onDisk).toEqual([`${first.hash}.jpg`]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("lets an injected processor re-encode and resize (nativeImage path)", async () => {
    const workspace = await createTempWorkspace();
    try {
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
      const cache = new ArtCache({
        dir: workspace.artCacheDir,
        processor: () => ({ bytes: png, mime: "image/png", width: 640, height: 480 }),
      });
      const stored = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      expect(stored.mime).toBe("image/png");
      expect(stored.relPath.endsWith(".png")).toBe(true);
      expect(stored.width).toBe(640);
      expect(stored.height).toBe(480);
      expect(await readdir(join(cache.dir, stored.hash.slice(0, 2)))).toEqual([`${stored.hash}.png`]);
    } finally {
      await workspace.cleanup();
    }
  });

  it("removes files, sweeps stale tmp files and unreferenced shards", async () => {
    const workspace = await createTempWorkspace();
    try {
      const now = Date.now();
      const cache = new ArtCache({ dir: workspace.artCacheDir, now: () => now });
      const stored = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      await mkdir(cache.tmpDir(), { recursive: true });
      const staleTmp = join(cache.tmpDir(), "stale.tmp");
      await writeFile(staleTmp, "tmp");
      await utimes(staleTmp, new Date(0), new Date(0));
      expect(await cache.sweepTmp(60_000)).toBe(1);

      const orphanDir = join(cache.dir, "ff");
      await mkdir(orphanDir, { recursive: true });
      const orphan = join(orphanDir, "deadbeef.jpg");
      await writeFile(orphan, "x");
      await utimes(orphan, new Date(0), new Date(0));
      const freshOrphan = join(orphanDir, "fresh.jpg");
      await writeFile(freshOrphan, "x");
      expect(await cache.sweepUnreferenced(new Set([stored.relPath]), 7 * 24 * 60 * 60 * 1000)).toBe(1);
      expect(await readdir(orphanDir)).toContain("fresh.jpg");

      expect(await cache.remove([stored.relPath])).toBe(1);
      await expect(stat(stored.absolutePath)).rejects.toThrow();
      expect(await cache.remove(["no/such/file.jpg"])).toBe(0);
    } finally {
      await workspace.cleanup();
    }
  });

  it("re-storing removed cover bytes recreates the file instead of resurrecting a stale hit", async () => {
    const workspace = await createTempWorkspace();
    try {
      const cache = new ArtCache({ dir: workspace.artCacheDir });
      const first = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      expect(await cache.remove([first.relPath])).toBe(1);
      await expect(stat(first.absolutePath)).rejects.toThrow();

      const second = await cache.store({ mime: "image/jpeg", bytes: TINY_ART_JPEG });
      expect(second.reused).toBe(false);
      await expect(stat(second.absolutePath)).resolves.toBeTruthy();
    } finally {
      await workspace.cleanup();
    }
  });
});
