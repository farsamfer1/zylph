/**
 * M2 dev media resolver: serves `track/<id>` files from inside a single allow-listed root
 * (`ZYLP_MEDIA_ROOT`), in a deterministic order, until the DB-backed resolver lands in M3.
 * `art/<id>` resolves to null here: art needs `<userData>/cache/art` and belongs to M3.
 *
 * Ids are positional: the resolver walks the root once, sorts media files by their
 * root-relative path and hands out `1..n`. That is enough for fixtures, probe runs and the
 * e2e probe; a real library gets stable row ids from the database in M3, and only this file
 * is replaced.
 *
 * Security: a resolver only ever returns a realpath that is a descendant of the root
 * (never a string `startsWith` — see `isPathInsideRoot`); a symlinked media file that escapes
 * the root throws `MediaAccessDeniedError`, which the handler answers with `403`.
 *
 * The walk is synchronous by contract (`MediaResolver` is `(id) => path | null`), cached for
 * the process lifetime, and only ever runs in development/dev-harness launches.
 */
import { readdirSync, realpathSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { MediaHost } from "../../shared/media";
import { MediaAccessDeniedError, type MediaResolver } from "./mediaHandler";

/** Audio extensions the dev resolver indexes; mirrors the codecs the app indexes (§2.1). */
export const DEV_MEDIA_EXTENSIONS: readonly string[] = [
  ".flac",
  ".mp3",
  ".ogg",
  ".oga",
  ".opus",
  ".wav",
  ".m4a",
  ".aac",
];

/** A guard against walking something absurd by accident (e.g. `ZYLP_MEDIA_ROOT=$HOME`). */
export const DEV_RESOLVER_MAX_FILES = 100_000;

interface RootIndex {
  realRoot: string;
  /** Absolute (not yet realpath'd) file paths, sorted by root-relative POSIX path. */
  files: string[];
}

/**
 * True when `candidate` is strictly inside `root`, comparing path segments rather than
 * prefixes (`/music2` must not pass for `/music`, and `..` must never escape).
 * Both arguments are expected to be absolute and path-normalised.
 */
export function isPathInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isMediaName(name: string): boolean {
  return DEV_MEDIA_EXTENSIONS.includes(extname(name).toLowerCase());
}

/** Sorted, symlink-safe recursive listing; hidden entries are skipped. */
function listMediaFiles(root: string): string[] {
  const files: string[] = [];
  const pending: string[] = [root];
  while (pending.length > 0 && files.length < DEV_RESOLVER_MAX_FILES) {
    const dir = pending.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (files.length >= DEV_RESOLVER_MAX_FILES) break;
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(full);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && isMediaName(entry.name)) {
        files.push(full);
      }
    }
  }
  files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return files;
}

function toRootIndex(mediaRoot: string): RootIndex | null {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(mediaRoot));
  } catch {
    return null;
  }
  return { realRoot, files: listMediaFiles(realRoot) };
}

/**
 * @param mediaRoot directory allowed to be served, or undefined/empty to disable dev media
 *   (the renderer then gets 404 for every media URL, which is the production-safe default).
 */
export function createDevMediaResolver(mediaRoot: string | undefined | null): MediaResolver {
  const trimmed = mediaRoot?.trim();
  let cached: RootIndex | null = null;
  let built = false;

  return function resolveDevMedia(host: MediaHost, id: string): string | null {
    // The dev source only serves audio tracks; art arrives with the DB resolver in M3.
    if (host !== "track") return null;
    if (!trimmed) return null;
    if (!built) {
      built = true;
      cached = toRootIndex(trimmed);
    }
    if (cached === null) return null;
    const numeric = Number(id);
    if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > cached.files.length) return null;

    const rawPath = cached.files[numeric - 1] as string;
    let realFile: string;
    try {
      realFile = realpathSync(rawPath);
    } catch {
      return null;
    }
    if (!isPathInsideRoot(cached.realRoot, realFile)) throw new MediaAccessDeniedError();
    return realFile;
  };
}
