/**
 * Filesystem walker for the scan pipeline.
 *
 * Read-only by construction: it never opens audio files and never writes anything. Symlinks
 * are never followed (loop guard + the root allowlist stays meaningful), dot-directories are
 * skipped, and the app's own cache/userData directories are excluded when a root contains
 * them.
 */
import { promises as fs } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export type WalkSkipReason = "unreadable";

/** Safety bound for pathological trees (a real music library is a handful of levels). */
const MAX_DEPTH = 64;

export type WalkEvent =
  | { kind: "file"; rootId: number; path: string; size: number; mtimeMs: number }
  | { kind: "skip"; rootId: number; path: string; reason: WalkSkipReason };

export interface WalkRoot {
  id: number;
  path: string;
}

export interface WalkOptions {
  /** Absolute paths (userData, art cache) that must never be walked. */
  ignorePaths?: readonly string[];
  /** Polled between directory reads; a cancelled walk ends at the next boundary. */
  isCancelled?: () => boolean;
}

function isInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`) && !rel.includes(`..${sep}`));
}

function isIgnored(target: string, ignorePaths: readonly string[]): boolean {
  const resolved = resolve(target);
  return ignorePaths.some((ignored) => isInside(resolve(ignored), resolved));
}

/**
 * Yields every regular, non-hidden file under the roots (unsupported extensions included —
 * the pipeline counts them as skipped so nothing is silently dropped). Directory order is
 * sorted for deterministic scans/tests.
 */
export async function* walkLibrary(
  roots: readonly WalkRoot[],
  options: WalkOptions = {},
): AsyncGenerator<WalkEvent> {
  const ignorePaths = (options.ignorePaths ?? []).map((path) => resolve(path));
  for (const root of roots) {
    const start = resolve(root.path);
    if (isIgnored(start, ignorePaths)) continue;
    // "Add files" roots are a single file: yield it directly instead of walking a directory.
    try {
      const stats = await fs.stat(start);
      if (stats.isFile()) {
        yield { kind: "file", rootId: root.id, path: start, size: stats.size, mtimeMs: stats.mtimeMs };
        continue;
      }
    } catch {
      yield { kind: "skip", rootId: root.id, path: start, reason: "unreadable" };
      continue;
    }
    yield* walkDirectory(start, root.id, ignorePaths, options, 0);
  }
}

/** Depth-first, sorted traversal so two scans of the same tree enumerate identically. */
async function* walkDirectory(
  dir: string,
  rootId: number,
  ignorePaths: readonly string[],
  options: WalkOptions,
  depth: number,
): AsyncGenerator<WalkEvent> {
  if (options.isCancelled?.() || depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    yield { kind: "skip", rootId, path: dir, reason: "unreadable" };
    return;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    if (options.isCancelled?.()) return;
    if (entry.name.startsWith(".")) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnored(fullPath, ignorePaths)) {
        yield* walkDirectory(fullPath, rootId, ignorePaths, options, depth + 1);
      }
      continue;
    }
    // Never follow symlinks: prevents loops and keeps the library to real files.
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (isIgnored(fullPath, ignorePaths)) continue;
    try {
      const stat = await fs.lstat(fullPath);
      if (!stat.isFile()) continue;
      yield {
        kind: "file",
        rootId,
        path: fullPath,
        size: stat.size,
        mtimeMs: Math.floor(stat.mtimeMs),
      };
    } catch {
      yield { kind: "skip", rootId, path: fullPath, reason: "unreadable" };
    }
  }
}
