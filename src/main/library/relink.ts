/**
 * Relink missing index rows to a folder the user picked after moving their library
 *.
 *
 * The scan pipeline marks a row `missing = 1` instead of deleting it, so playlists, play
 * history and Loved entries survive a moved folder. This module is the read-only walk plus
 * one narrow update that points such rows at their file again: `path`, `root_id` and
 * `missing` change; nothing else on the row is touched.
 *
 * Safety rules (a wrong relink is worse than a still-missing row):
 * - Only regular, non-hidden files with an extension in `AUDIO_EXTENSION_SET` are candidates.
 * - A candidate may only be used when at least one identity tier makes the pairing
 *   unambiguous. Tiers, in order:
 *   1. same filename (case-insensitive) and exactly one candidate for exactly one row;
 *   2. same filename + same byte size (`tracks.file_size` exists) and exactly one candidate
 *      for exactly one row;
 *   3. filename + duration within ±2s would be the next tier, but the walk only reports
 *      size/mtime and this path must never parse tags, so candidate durations are not
 *      cheaply available. The schema does store `duration_ms` for indexed rows, yet a
 *      candidate file is by definition not indexed; the tier is therefore deliberately not
 *      implemented here rather than guessed from a value we do not have.
 * - A file claimed by one row is never claimed by another; a file already owned by a
 *   different track row (the `UNIQUE(path)` owner) is never taken, including a row matched
 *   earlier in the same pass. Ambiguous groups stay missing.
 * - An unreadable/missing chosen directory is not an error: the walk reports nothing and the
 *   pass returns its (zero) counts.
 *
 * No Electron imports and no stdout logging: this unit runs in plain Node and in tests.
 */
import { basename, extname } from "node:path";
import type { RelinkResult } from "../../shared/types/relink";
import type { DatabaseHandle, DbValue } from "../db/open";
import { AUDIO_EXTENSION_SET } from "./tags";
import { walkLibrary } from "./walk";

export interface RelinkMissingOptions {
  /** Open, migrated main-process connection. */
  db: DatabaseHandle;
  /** Absolute folder the user chose (an existing scan root; `rootId` below). */
  directory: string;
  /** `scan_roots.id` that owns the chosen folder. Matched rows are re-homed to it. */
  rootId: number;
  /** Absolute paths (userData, art cache) that must never be walked. */
  ignorePaths?: readonly string[];
  /** Polled between walk steps; cancellation stops the walk but still applies safe matches. */
  isCancelled?: () => boolean;
  /** Safety cap on walked regular files, default 200_000. */
  limit?: number;
}

/** Refuse to walk more than this many regular files unless the caller says otherwise. */
const DEFAULT_FILE_LIMIT = 200_000;

/** Bound for `IN (...)` lookups so a statement never exceeds SQLite's parameter limit. */
const PATH_LOOKUP_BATCH = 250;

interface TrackRow {
  id: number;
  path: string;
  file_size: number;
}

interface MissingTrack {
  id: number;
  fileSize: number;
  /** `basename(path).toLowerCase()` — the only filename identity we trust. */
  nameKey: string;
}

interface CandidateFile {
  path: string;
  size: number;
  nameKey: string;
}

interface Proposal {
  track: MissingTrack;
  candidate: CandidateFile;
}

function nameKeyOf(path: string): string {
  return basename(path).toLowerCase();
}

function resolveFileLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_FILE_LIMIT;
  return Math.max(0, Math.floor(limit));
}

/**
 * Walks the chosen folder once, counting every regular file visited (the caller-visible
 * `scannedFiles`) and keeping the indexable audio files as match candidates. `walkLibrary`
 * already turns unreadable directories into skip events, so a missing folder simply yields
 * no candidates instead of throwing.
 */
async function collectCandidates(
  options: RelinkMissingOptions,
  fileLimit: number,
): Promise<{ candidates: CandidateFile[]; scannedFiles: number }> {
  const candidates: CandidateFile[] = [];
  let scannedFiles = 0;
  const walk = walkLibrary([{ id: options.rootId, path: options.directory }], {
    ignorePaths: options.ignorePaths,
    isCancelled: options.isCancelled,
  });
  for await (const event of walk) {
    if (event.kind !== "file") continue;
    if (scannedFiles >= fileLimit) break;
    if (options.isCancelled?.()) break;
    scannedFiles += 1;
    if (!AUDIO_EXTENSION_SET.has(extname(event.path).toLowerCase())) continue;
    candidates.push({ path: event.path, size: event.size, nameKey: nameKeyOf(event.path) });
  }
  return { candidates, scannedFiles };
}

/**
 * `path -> tracks.id` for the candidate paths, so matching never proposes a file that the
 * `UNIQUE(path)` index already owns. A row may still be re-linked to its own current path
 * (e.g. the drive came back at the same mount point): the owner check allows the same id.
 */
function loadPathOwners(db: DatabaseHandle, paths: readonly string[]): Map<string, number> {
  const owners = new Map<string, number>();
  for (let start = 0; start < paths.length; start += PATH_LOOKUP_BATCH) {
    const batch = paths.slice(start, start + PATH_LOOKUP_BATCH);
    if (batch.length === 0) continue;
    const params: Record<string, DbValue> = {};
    const placeholders = batch.map((path, index) => {
      params[`p${index}`] = path;
      return `:p${index}`;
    });
    const rows = db
      .prepare<{ id: number; path: string }>(
        `SELECT id, path FROM tracks WHERE path IN (${placeholders.join(", ")})`,
      )
      .all(params);
    for (const row of rows) owners.set(row.path, row.id);
  }
  return owners;
}

function isAvailableFor(
  candidate: CandidateFile,
  track: MissingTrack,
  owners: ReadonlyMap<string, number>,
): boolean {
  const ownerId = owners.get(candidate.path);
  return ownerId === undefined || ownerId === track.id;
}

/**
 * Runs one identity tier over the still-unmatched rows.
 *
 * Each row may propose at most one candidate (the tier predicate must leave exactly one).
 * Proposals are collected per file first: if two rows propose the same file the mapping is
 * ambiguous and *both* are rejected rather than resolved by iteration order. Assigned files
 * and rows are removed from the pool before the next tier runs.
 */
function assignTier(
  pending: readonly MissingTrack[],
  byName: ReadonlyMap<string, readonly CandidateFile[]>,
  owners: ReadonlyMap<string, number>,
  claimed: Set<string>,
  assignments: Map<number, CandidateFile>,
  matches: (track: MissingTrack, candidate: CandidateFile) => boolean,
): MissingTrack[] {
  const proposals = new Map<string, Proposal[]>();
  for (const track of pending) {
    const candidates = byName.get(track.nameKey);
    if (!candidates) continue;
    const matching = candidates.filter(
      (candidate) =>
        !claimed.has(candidate.path) && isAvailableFor(candidate, track, owners) && matches(track, candidate),
    );
    if (matching.length !== 1) continue;
    const candidate = matching[0];
    if (!candidate) continue;
    const proposal = proposals.get(candidate.path);
    if (proposal) proposal.push({ track, candidate });
    else proposals.set(candidate.path, [{ track, candidate }]);
  }

  const assigned = new Set<number>();
  for (const proposal of proposals.values()) {
    if (proposal.length !== 1) continue;
    const only = proposal[0];
    if (!only) continue;
    assignments.set(only.track.id, only.candidate);
    claimed.add(only.candidate.path);
    assigned.add(only.track.id);
  }
  if (assigned.size === 0) return [...pending];
  return pending.filter((track) => !assigned.has(track.id));
}

/**
 * Applies every safe assignment in one transaction. Only `path`, `root_id` and `missing`
 * change, so playlist items, play history and favourites keep pointing at the same row id.
 *
 * The `UNIQUE(path)` guard is checked again here against the live table (a row assigned
 * earlier in the pass may already own the path); a collision drops that one pairing, never
 * the whole pass. Returns the number of rows actually updated.
 */
function applyAssignments(
  db: DatabaseHandle,
  assignments: ReadonlyMap<number, CandidateFile>,
  rootId: number,
): number {
  if (assignments.size === 0) return 0;
  const findOwner = db.prepare<{ id: number }>("SELECT id FROM tracks WHERE path = :path");
  const update = db.prepare(
    "UPDATE tracks SET path = :path, root_id = :rootId, missing = 0 WHERE id = :id",
  );
  return db.transaction(() => {
    let relinked = 0;
    for (const [trackId, candidate] of assignments) {
      const owner = findOwner.get({ path: candidate.path });
      if (owner !== undefined && owner.id !== trackId) continue;
      relinked += update.run({ path: candidate.path, rootId, id: trackId }).changes;
    }
    return relinked;
  });
}

/** Missing rows after the pass (includes rows that were never candidates). */
function countMissingTracks(db: DatabaseHandle): number {
  const row = db.prepare<{ count: number }>("SELECT count(*) AS count FROM tracks WHERE missing = 1").get();
  return row?.count ?? 0;
}

/**
 * Re-points `missing = 1` rows at the matching files under `directory`.
 *
 * Returns the pass counts; `canceled` is always false because the folder-picker cancellation
 * is the caller's concern (`RelinkResult.canceled`), not this pure data-layer pass.
 */
export async function relinkMissingTracks(options: RelinkMissingOptions): Promise<RelinkResult> {
  const missingRows = options.db
    .prepare<TrackRow>("SELECT id, path, file_size FROM tracks WHERE missing = 1 ORDER BY id ASC")
    .all();
  if (missingRows.length === 0) {
    return { canceled: false, relinked: 0, stillMissing: 0, scannedFiles: 0 };
  }

  const missing: MissingTrack[] = missingRows.map((row) => ({
    id: row.id,
    fileSize: row.file_size,
    nameKey: nameKeyOf(row.path),
  }));

  const { candidates, scannedFiles } = await collectCandidates(options, resolveFileLimit(options.limit));
  const owners = loadPathOwners(
    options.db,
    candidates.map((candidate) => candidate.path),
  );
  const byName = new Map<string, CandidateFile[]>();
  for (const candidate of candidates) {
    const group = byName.get(candidate.nameKey);
    if (group) group.push(candidate);
    else byName.set(candidate.nameKey, [candidate]);
  }

  const claimed = new Set<string>();
  const assignments = new Map<number, CandidateFile>();
  let pending = missing;
  // Tier 1: unique filename on both sides.
  pending = assignTier(pending, byName, owners, claimed, assignments, () => true);
  // Tier 2: filename + byte size (schema stores file_size). No tier 3: candidate durations
  // are only knowable by parsing tags, which the relink pass must not do (see module docs).
  assignTier(pending, byName, owners, claimed, assignments, (track, candidate) => candidate.size === track.fileSize);

  const relinked = applyAssignments(options.db, assignments, options.rootId);
  return {
    canceled: false,
    relinked,
    stillMissing: countMissingTracks(options.db),
    scannedFiles,
  };
}
