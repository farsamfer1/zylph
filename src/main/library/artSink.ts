/**
 * Art cache:
 * `<userData>/cache/art/<ab>/<hash>.<ext>`, sharded by the first hash byte, written
 * atomically (`.tmp` + fsync + rename), deduplicated by content hash.
 *
 * Encoding/resizing is injected: the app passes a `nativeImage`-based processor from the
 * main process (longest side 640 px, JPEG q82); tests and the electron-free pipeline use the
 * pass-through processor, which keeps the original bytes and reads the dimensions from the
 * file header. Nothing here imports electron.
 */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";

export interface ArtImage {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

export interface ArtProcessorInput {
  bytes: Uint8Array;
  mime: string;
  hash: string;
}

/** Encodes/normalises an embedded picture before it is cached. */
export type ArtProcessor = (input: ArtProcessorInput) => ArtImage | Promise<ArtImage>;

export interface StoredArt extends ArtImage {
  hash: string;
  byteSize: number;
  relPath: string;
  absolutePath: string;
  reused: boolean;
}

export interface ArtCacheOptions {
  /** `<userData>/cache/art`. */
  dir: string;
  processor?: ArtProcessor;
  now?: () => number;
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
};

export function extensionForMime(mime: string): string {
  return MIME_EXTENSIONS[mime.toLowerCase()] ?? "bin";
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Dimensions from PNG IHDR or JPEG SOFn markers. Unknown formats return 0x0. */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PNG: 8-byte signature, then length(4) + "IHDR" + width(4) + height(4).
  if (bytes.byteLength >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  // JPEG: SOI then marker segments; SOF0..SOF15 carry the frame dimensions.
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1] ?? 0;
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        offset += 2;
        continue;
      }
      const length = view.getUint16(offset + 2);
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) {
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return { width: 0, height: 0 };
}

/** Default processor: keep bytes/mime as-is, derive dimensions from the header. */
export const passThroughArtProcessor: ArtProcessor = (input: ArtProcessorInput): ArtImage => ({
  bytes: input.bytes,
  mime: input.mime,
  ...readImageDimensions(input.bytes),
});

function randomSuffix(): string {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Content-addressed, crash-safe art store. One instance per process. */
export class ArtCache {
  readonly dir: string;
  private readonly processor: ArtProcessor;
  private readonly now: () => number;
  private readonly known = new Map<string, StoredArt>();
  private writes = 0;

  constructor(options: ArtCacheOptions) {
    this.dir = options.dir;
    this.processor = options.processor ?? passThroughArtProcessor;
    this.now = options.now ?? (() => Date.now());
  }

  tmpDir(): string {
    return join(this.dir, "tmp");
  }

  absolutePath(relPath: string): string {
    return join(this.dir, relPath);
  }

  /**
   * Stores one picture and returns its cache metadata. Deduplicated by sha256 of the bytes:
   * the second call for the same content performs no writes.
   */
  async store(input: { hash?: string; mime: string; bytes: Uint8Array }): Promise<StoredArt> {
    const hash = sha256Hex(input.bytes);
    const known = this.known.get(hash);
    if (known) return { ...known, reused: true };
    const image = await this.processor({ bytes: input.bytes, mime: input.mime, hash });
    const mime = image.mime || input.mime || "image/jpeg";
    const extension = extensionForMime(mime);
    const relPath = join(hash.slice(0, 2), `${hash}.${extension}`);
    const absolutePath = this.absolutePath(relPath);
    const result: StoredArt = {
      hash,
      mime,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      byteSize: image.bytes.byteLength,
      relPath,
      absolutePath,
      reused: false,
    };
    try {
      const existing = await fs.stat(absolutePath);
      if (existing.isFile() && existing.size > 0) {
        this.known.set(hash, result);
        return { ...result, reused: true };
      }
    } catch {
      /* not cached yet */
    }
    await fs.mkdir(join(this.dir, hash.slice(0, 2)), { recursive: true });
    const tmpPath = join(this.tmpDir(), `${hash}.${randomSuffix()}.tmp`);
    await fs.mkdir(this.tmpDir(), { recursive: true });
    this.writes += 1;
    const handle = await fs.open(tmpPath, "w");
    try {
      await handle.writeFile(image.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.rename(tmpPath, absolutePath);
    } catch (error) {
      await fs.rm(tmpPath, { force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "EPERM") throw error;
    }
    this.known.set(hash, result);
    return result;
  }

  /** Fractional writes performed by this instance (tests assert dedupe: 1 write, 2 hits). */
  writeCount(): number {
    return this.writes;
  }

  /** Deletes cached art files whose rows were removed; best effort. */
  async remove(relPaths: readonly string[]): Promise<number> {
    // Evict first: a later store() of the same bytes must not resurrect a row pointing
    // at a file this call just unlinked.
    const removing = new Set(relPaths);
    for (const [hash, known] of this.known) {
      if (removing.has(known.relPath)) this.known.delete(hash);
    }
    let removed = 0;
    for (const relPath of relPaths) {
      const target = this.absolutePath(relPath);
      try {
        const stat = await fs.stat(target);
        if (!stat.isFile()) continue;
        await fs.rm(target, { force: true });
        removed += 1;
      } catch {
        /* already gone: best effort, logged by the caller */
      }
    }
    return removed;
  }

  /** Removes stale `.tmp` files left by a crash mid-write. */
  async sweepTmp(maxAgeMs = 60 * 60 * 1000): Promise<number> {
    const cutoff = this.now() - maxAgeMs;
    let removed = 0;
    let names: string[];
    try {
      names = await fs.readdir(this.tmpDir());
    } catch {
      return 0;
    }
    for (const name of names) {
      const path = join(this.tmpDir(), name);
      try {
        const stat = await fs.stat(path);
        if (stat.mtimeMs < cutoff) {
          await fs.rm(path, { force: true });
          removed += 1;
        }
      } catch {
        /* raced with another sweep */
      }
    }
    return removed;
  }

  /**
   * Startup sweep: deletes cache files not referenced by the DB and older than the cutoff
   *.
   */
  async sweepUnreferenced(referencedRelPaths: ReadonlySet<string>, olderThanMs = 7 * 24 * 60 * 60 * 1000): Promise<number> {
    const cutoff = this.now() - olderThanMs;
    let removed = 0;
    await this.sweepTmp();
    let shards: string[];
    try {
      shards = await fs.readdir(this.dir);
    } catch {
      return 0;
    }
    for (const shard of shards) {
      if (shard === "tmp") continue;
      const shardDir = join(this.dir, shard);
      let files: string[];
      try {
        files = await fs.readdir(shardDir);
      } catch {
        continue;
      }
      for (const file of files) {
        const relPath = join(shard, file);
        if (referencedRelPaths.has(relPath)) continue;
        try {
          const stat = await fs.stat(join(shardDir, file));
          if (stat.mtimeMs < cutoff) {
            await fs.rm(join(shardDir, file), { force: true });
            removed += 1;
          }
        } catch {
          /* raced */
        }
      }
    }
    return removed;
  }
}
