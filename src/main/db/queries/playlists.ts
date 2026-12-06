/**
 * Playlist queries: CRUD, ordered-item mutations and summary aggregates
 *. Every mutation runs in exactly one transaction and
 * bumps `playlists.updated_at` when it changes rows; positions stay contiguous from 0.
 *
 * Missing tracks: items are read with `LEFT JOIN track_view` and carry `trackId` plus an
 * explicit `missing` flag, so an item whose file disappeared is still returned (rendered as
 * missing) instead of being filtered out. The canonical schema declares
 * `playlist_items.track_id ... ON DELETE CASCADE` (schema.sql); this layer cannot change
 * that DDL, so the surviving representation of a vanished file is `tracks.missing = 1`
 * (play-time discovery, reset by the next scan). The LEFT JOIN additionally
 * keeps the item visible if the row itself is gone (e.g. `foreign_keys` was OFF when it
 * was deleted, or a pre-M4 database). Keep this contract in sync with
 * `src/shared/types/playlist.ts`.
 *
 * Names are trimmed and capped; a duplicate name (case-insensitive, as the unique index
 * says) raises `PlaylistError` so the IPC layer can tag it instead of leaking SQL errors.
 */
import type {
  PlaylistClearResult,
  PlaylistDetail,
  PlaylistItem,
  PlaylistItemChangeResult,
  PlaylistItemsPage,
  PlaylistItemsQuery,
  PlaylistListQuery,
  PlaylistMoveResult,
  PlaylistPage,
  PlaylistSummary,
  PlaylistTrackChangeResult,
} from "../../../shared/types/playlist";
import { mapTrackRow, type TrackRow } from "../mappers";
import type { DatabaseHandle, DbValue } from "../open";
import { clampLimit, clampOffset, isFiniteInteger } from "./limits";

/** Longest accepted playlist name; the UI truncates long file names before importing. */
export const MAX_PLAYLIST_NAME = 200;
/** `IN (...)` chunk size: stays well under SQLite's default parameter limit. */
const PARAM_CHUNK = 400;

export type PlaylistErrorCode = "NOT_FOUND" | "NAME_TAKEN" | "INVALID_REQUEST";

/** Tagged data-layer error: the IPC layer turns `code` into a `WireResult` failure. */
export class PlaylistError extends Error {
  constructor(
    readonly code: PlaylistErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PlaylistError";
  }
}

interface PlaylistSummaryRow {
  id: number;
  name: string;
  created_at: number;
  updated_at: number;
  item_count: number;
  duration_ms: number;
}

/** `track_view` columns are all NULL for the LEFT JOIN of an item whose row is gone. */
type NullableTrackRow = { [K in keyof TrackRow]: TrackRow[K] | null };
type PlaylistItemRow = NullableTrackRow & {
  item_id: number;
  position: number;
  item_track_id: number;
};

/** One export row: the track path lives only on `tracks`, never in `track_view`. */
export interface PlaylistExportRow {
  itemId: number;
  position: number;
  trackId: number;
  path: string | null;
  title: string;
  artistName: string;
  durationMs: number;
  missing: boolean;
}

/** Item count and duration come from the index; missing durations are not invented (§4.5). */
const SUMMARY_SELECT = `
  SELECT p.id, p.name, p.created_at, p.updated_at,
         count(pi.id) AS item_count,
         coalesce(sum(CASE WHEN v.missing = 0 THEN v.duration_ms END), 0) AS duration_ms
  FROM playlists AS p
  LEFT JOIN playlist_items AS pi ON pi.playlist_id = p.id
  LEFT JOIN track_view AS v ON v.id = pi.track_id`;

function mapPlaylistSummaryRow(row: PlaylistSummaryRow): PlaylistSummary {
  return {
    id: Number(row.id),
    name: row.name,
    itemCount: Number(row.item_count ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapPlaylistItemRow(row: PlaylistItemRow): PlaylistItem {
  // `track_view` fills every column when the LEFT JOIN matched; the cast is confined here.
  const track = row.id === null ? null : mapTrackRow(row as unknown as TrackRow);
  return {
    itemId: Number(row.item_id),
    position: Number(row.position),
    trackId: Number(row.item_track_id),
    track,
    missing: track === null || track.missing,
  };
}

function requireId(value: unknown, label: string): number {
  if (!isFiniteInteger(value) || value <= 0) {
    throw new PlaylistError("INVALID_REQUEST", `${label} must be a positive integer`);
  }
  return value;
}

/** Dedupes while keeping the caller order (first occurrence wins). */
function uniqueIds(values: readonly number[], label: string): number[] {
  if (!Array.isArray(values)) throw new PlaylistError("INVALID_REQUEST", `${label} must be an array of ids`);
  const seen = new Set<number>();
  const result: number[] = [];
  for (const value of values) {
    const id = requireId(value, label);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

/** Trims, collapses line breaks and caps length; empty names are rejected. */
function normalizePlaylistName(name: unknown): string {
  if (typeof name !== "string") throw new PlaylistError("INVALID_REQUEST", "playlist name must be a string");
  const clean = name.replace(/[\r\n\t]+/g, " ").trim();
  if (clean.length === 0) throw new PlaylistError("INVALID_REQUEST", "playlist name cannot be empty");
  if (clean.length > MAX_PLAYLIST_NAME) {
    throw new PlaylistError("INVALID_REQUEST", `playlist name is longer than ${MAX_PLAYLIST_NAME} characters`);
  }
  return clean;
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

function insertPlaylistRow(db: DatabaseHandle, name: string, now: number): number {
  try {
    const result = db
      .prepare("INSERT INTO playlists(name, created_at, updated_at) VALUES (:name, :now, :now)")
      .run({ name, now });
    return Number(result.lastInsertRowid);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new PlaylistError("NAME_TAKEN", `a playlist named "${name}" already exists`);
    }
    throw error;
  }
}

function playlistExists(db: DatabaseHandle, playlistId: number): boolean {
  return db.prepare<{ id: number }>("SELECT id FROM playlists WHERE id = :id").get({ id: playlistId }) !== undefined;
}

function findPlaylistIdByName(db: DatabaseHandle, name: string): number | null {
  const row = db
    .prepare<{ id: number }>("SELECT id FROM playlists WHERE name = :name COLLATE NOCASE")
    .get({ name });
  return row ? Number(row.id) : null;
}

function touchUpdatedAt(db: DatabaseHandle, playlistId: number, now: number): void {
  db.prepare("UPDATE playlists SET updated_at = :now WHERE id = :id").run({ now, id: playlistId });
}

function countPlaylistItems(db: DatabaseHandle, playlistId: number): number {
  const row = db
    .prepare<{ total: number }>("SELECT count(*) AS total FROM playlist_items WHERE playlist_id = :id")
    .get({ id: playlistId });
  return Number(row?.total ?? 0);
}

/** `IN (...)`: SQL identifiers are constants, only values are parameterised. */
function chunks<T>(values: readonly T[], size = PARAM_CHUNK): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

/**
 * Renumbers a playlist's items to contiguous positions using the documented
 * `row_number() OVER (ORDER BY position)` technique. The window runs into a TEMP table so
 * the UPDATE never reads the table it is writing; the prepared statement is cached by the
 * driver between calls.
 */
function renumberPlaylistItems(db: DatabaseHandle, playlistId: number): void {
  db.prepare(
    `CREATE TEMP TABLE IF NOT EXISTS zylph_playlist_order (
       id INTEGER PRIMARY KEY, position INTEGER NOT NULL)`,
  ).run();
  db.transaction(() => {
    db.prepare("DELETE FROM zylph_playlist_order").run();
    db.prepare(
      `INSERT INTO zylph_playlist_order(id, position)
       SELECT id, row_number() OVER (ORDER BY position ASC, id ASC) - 1
       FROM playlist_items WHERE playlist_id = :playlistId`,
    ).run({ playlistId });
    db.prepare(
      `UPDATE playlist_items
       SET position = (SELECT ordered.position FROM zylph_playlist_order AS ordered
                       WHERE ordered.id = playlist_items.id)
       WHERE playlist_id = :playlistId`,
    ).run({ playlistId });
  });
}

// ---------------------------------------------------------------------------
// Read side
// ---------------------------------------------------------------------------

export function countPlaylists(db: DatabaseHandle): number {
  const row = db.prepare<{ total: number }>("SELECT count(*) AS total FROM playlists").get();
  return Number(row?.total ?? 0);
}

/** Paginated playlist summaries, alphabetical (case-insensitive) then by id. */
export function listPlaylists(db: DatabaseHandle, query: PlaylistListQuery): PlaylistPage {
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const total = countPlaylists(db);
  if (limit === 0 || total === 0) return { items: [], total, offset, limit };
  const rows = db
    .prepare<PlaylistSummaryRow>(
      `${SUMMARY_SELECT}
       GROUP BY p.id ORDER BY p.name COLLATE NOCASE ASC, p.id ASC
       LIMIT :limit OFFSET :offset`,
    )
    .all({ limit, offset });
  return { items: rows.map(mapPlaylistSummaryRow), total, offset, limit };
}

/** One summary with index-derived counts, or `null` when the playlist does not exist. */
export function getPlaylistSummary(db: DatabaseHandle, playlistId: number): PlaylistSummary | null {
  const id = requireId(playlistId, "playlistId");
  const row = db
    .prepare<PlaylistSummaryRow>(`${SUMMARY_SELECT} WHERE p.id = :id GROUP BY p.id`)
    .get({ id });
  return row ? mapPlaylistSummaryRow(row) : null;
}

function playlistItemPage(
  db: DatabaseHandle,
  playlistId: number,
  offset: number,
  limit: number,
): PlaylistItemsPage {
  const total = countPlaylistItems(db, playlistId);
  const items =
    limit === 0 || total === 0
      ? []
      : db
          .prepare<PlaylistItemRow>(
            `SELECT pi.id AS item_id, pi.position, pi.track_id AS item_track_id, v.*
             FROM playlist_items AS pi
             LEFT JOIN track_view AS v ON v.id = pi.track_id
             WHERE pi.playlist_id = :playlistId
             ORDER BY pi.position ASC, pi.id ASC
             LIMIT :limit OFFSET :offset`,
          )
          .all({ playlistId, limit, offset })
          .map(mapPlaylistItemRow);
  return { playlistId, items, total, offset, limit };
}

/** One ordered page of items (stored order); `null` when the playlist does not exist. */
export function getPlaylistItems(db: DatabaseHandle, query: PlaylistItemsQuery): PlaylistItemsPage | null {
  const playlistId = requireId(query?.playlistId, "playlistId");
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  if (!playlistExists(db, playlistId)) return null;
  return playlistItemPage(db, playlistId, offset, limit);
}

/** `playlist.get`: summary + one ordered page of items in a single call. */
export function getPlaylistDetail(db: DatabaseHandle, query: PlaylistItemsQuery): PlaylistDetail | null {
  const playlistId = requireId(query?.playlistId, "playlistId");
  const offset = clampOffset(query?.offset);
  const limit = clampLimit(query?.limit);
  const playlist = getPlaylistSummary(db, playlistId);
  if (!playlist) return null;
  return { playlist, items: playlistItemPage(db, playlistId, offset, limit) };
}

/**
 * All items with their indexed file path, in stored order — the m3u export source.
 * `path` is null only when the track row is gone from the index; the IPC layer reports
 * those items as skipped instead of inventing a path.
 */
export function getPlaylistExportRows(
  db: DatabaseHandle,
  playlistId: number,
): PlaylistExportRow[] | null {
  const id = requireId(playlistId, "playlistId");
  if (!playlistExists(db, id)) return null;
  const rows = db
    .prepare<{
      item_id: number;
      position: number;
      track_id: number;
      path: string | null;
      title: string | null;
      artist_name: string | null;
      duration_ms: number | null;
      missing: number | null;
    }>(
      `SELECT pi.id AS item_id, pi.position, pi.track_id, t.path, t.title, t.artist_name,
              t.duration_ms, t.missing
       FROM playlist_items AS pi
       LEFT JOIN tracks AS t ON t.id = pi.track_id
       WHERE pi.playlist_id = :playlistId
       ORDER BY pi.position ASC, pi.id ASC`,
    )
    .all({ playlistId: id });
  return rows.map((row) => ({
    itemId: Number(row.item_id),
    position: Number(row.position),
    trackId: Number(row.track_id),
    path: row.path,
    title: row.title ?? "",
    artistName: row.artist_name ?? "",
    durationMs: Number(row.duration_ms ?? 0),
    missing: row.path === null || row.missing === 1,
  }));
}

/**
 * Rows that may be written to m3u: a real indexed path whose track is not marked missing.
 * Missing rows keep a stale path in the index; exporting it would hand another player a dead
 * entry, so the IPC layer counts it as skipped instead.
 */
export interface M3uExportSelection {
  rows: Array<PlaylistExportRow & { path: string }>;
  skipped: number;
}

export function selectM3uExportRows(rows: readonly PlaylistExportRow[]): M3uExportSelection {
  const exportable = rows.filter(
    (row): row is PlaylistExportRow & { path: string } => row.path !== null && !row.missing,
  );
  return { rows: exportable, skipped: rows.length - exportable.length };
}

/**
 * Maps absolute indexed paths to track ids for m3u import (exact match, chunked).
 * Unmatched paths are simply absent from the map: the index never invents a track.
 */
export function resolveTrackIdsByPaths(
  db: DatabaseHandle,
  paths: readonly string[],
): Map<string, number> {
  const wanted = [...new Set(paths.filter((path) => typeof path === "string" && path.length > 0))];
  const resolved = new Map<string, number>();
  for (const chunk of chunks(wanted)) {
    const params: Record<string, DbValue> = {};
    const placeholders = chunk.map((path, index) => {
      const key = `path${index}`;
      params[key] = path;
      return `:${key}`;
    });
    const rows = db
      .prepare<{ id: number; path: string }>(`SELECT id, path FROM tracks WHERE path IN (${placeholders.join(", ")})`)
      .all(params);
    for (const row of rows) resolved.set(row.path, Number(row.id));
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Write side (one transaction per mutation)
// ---------------------------------------------------------------------------

/** Creates a playlist; `NAME_TAKEN` when a case-insensitive duplicate exists. */
export function createPlaylist(
  db: DatabaseHandle,
  name: string,
  now: number = Date.now(),
): PlaylistSummary {
  const clean = normalizePlaylistName(name);
  return db.transaction(() => {
    if (findPlaylistIdByName(db, clean) !== null) {
      throw new PlaylistError("NAME_TAKEN", `a playlist named "${clean}" already exists`);
    }
    const playlistId = insertPlaylistRow(db, clean, now);
    const summary = getPlaylistSummary(db, playlistId);
    if (!summary) throw new Error(`playlist ${playlistId} vanished right after insert`);
    return summary;
  });
}

/** Renames a playlist; `NOT_FOUND` / `NAME_TAKEN` are tagged. */
export function renamePlaylist(
  db: DatabaseHandle,
  playlistId: number,
  name: string,
  now: number = Date.now(),
): PlaylistSummary {
  const id = requireId(playlistId, "playlistId");
  const clean = normalizePlaylistName(name);
  return db.transaction(() => {
    if (!playlistExists(db, id)) throw new PlaylistError("NOT_FOUND", `playlist ${id} does not exist`);
    const conflict = findPlaylistIdByName(db, clean);
    if (conflict !== null && conflict !== id) {
      throw new PlaylistError("NAME_TAKEN", `a playlist named "${clean}" already exists`);
    }
    try {
      db.prepare("UPDATE playlists SET name = :name, updated_at = :now WHERE id = :id").run({
        name: clean,
        now,
        id,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new PlaylistError("NAME_TAKEN", `a playlist named "${clean}" already exists`);
      }
      throw error;
    }
    const summary = getPlaylistSummary(db, id);
    if (!summary) throw new PlaylistError("NOT_FOUND", `playlist ${id} does not exist`);
    return summary;
  });
}

/** Deletes a playlist (items cascade); `false` when it did not exist. */
export function deletePlaylist(db: DatabaseHandle, playlistId: number): boolean {
  const id = requireId(playlistId, "playlistId");
  return db.transaction(() => db.prepare("DELETE FROM playlists WHERE id = :id").run({ id }).changes > 0);
}

/** Removes every item but keeps the playlist; `null` when the playlist does not exist. */
export function clearPlaylist(
  db: DatabaseHandle,
  playlistId: number,
  now: number = Date.now(),
): PlaylistClearResult | null {
  const id = requireId(playlistId, "playlistId");
  return db.transaction(() => {
    if (!playlistExists(db, id)) return null;
    const removed = db
      .prepare("DELETE FROM playlist_items WHERE playlist_id = :id")
      .run({ id }).changes;
    touchUpdatedAt(db, id, now);
    return { removed, itemCount: 0 };
  });
}

export interface AddPlaylistTracksOptions {
  /** Insertion point (0 = before the first item). Omit to append. */
  atIndex?: number;
  now?: number;
}

/**
 * Appends/inserts tracks in caller order. Ids already in the playlist, unknown ids and
 * repeated ids are skipped (never duplicated); `skipped` reports the requested entries
 * that were not inserted. `null` when the playlist does not exist.
 */
export function addPlaylistTracks(
  db: DatabaseHandle,
  playlistId: number,
  trackIds: readonly number[],
  options: AddPlaylistTracksOptions = {},
): PlaylistTrackChangeResult | null {
  const id = requireId(playlistId, "playlistId");
  const now = options.now ?? Date.now();
  const requested = uniqueIds(trackIds, "trackIds");
  const requestedCount = Array.isArray(trackIds) ? trackIds.length : 0;

  return db.transaction(() => {
    if (!playlistExists(db, id)) return null;
    const itemCountBefore = countPlaylistItems(db, id);
    const existingTrackIds = new Set(
      db
        .prepare<{ track_id: number }>("SELECT track_id FROM playlist_items WHERE playlist_id = :id")
        .all({ id })
        .map((row) => Number(row.track_id)),
    );
    const candidates = requested.filter((trackId) => !existingTrackIds.has(trackId));
    const known = findExistingTrackIds(db, candidates);
    const toAdd = candidates.filter((trackId) => known.has(trackId));
    const skipped = requestedCount - toAdd.length;
    if (toAdd.length === 0) {
      touchUpdatedAt(db, id, now);
      return { added: 0, skipped, itemCount: itemCountBefore };
    }

    const insertAt = clampIndex(options.atIndex, 0, itemCountBefore);
    if (insertAt < itemCountBefore) {
      db.prepare(
        `UPDATE playlist_items SET position = position + :delta
         WHERE playlist_id = :id AND position >= :insertAt`,
      ).run({ delta: toAdd.length, id, insertAt });
    }
    const insert = db.prepare(
      `INSERT INTO playlist_items(playlist_id, track_id, position, added_at)
       VALUES (:id, :trackId, :position, :now)`,
    );
    toAdd.forEach((trackId, index) => {
      insert.run({ id, trackId, position: insertAt + index, now });
    });
    touchUpdatedAt(db, id, now);
    return { added: toAdd.length, skipped, itemCount: itemCountBefore + toAdd.length };
  });
}

/** Removes items by stable id, then renumbers the remaining items contiguously. */
export function removePlaylistItems(
  db: DatabaseHandle,
  playlistId: number,
  itemIds: readonly number[],
  now: number = Date.now(),
): PlaylistItemChangeResult | null {
  const id = requireId(playlistId, "playlistId");
  const ids = uniqueIds(itemIds, "itemIds");
  return db.transaction(() => {
    if (!playlistExists(db, id)) return null;
    let removed = 0;
    for (const chunk of chunks(ids)) {
      if (chunk.length === 0) continue;
      const params: Record<string, DbValue> = { id };
      const placeholders = chunk.map((itemId, index) => {
        const key = `item${index}`;
        params[key] = itemId;
        return `:${key}`;
      });
      removed += db
        .prepare(
          `DELETE FROM playlist_items
           WHERE playlist_id = :id AND id IN (${placeholders.join(", ")})`,
        )
        .run(params).changes;
    }
    if (removed > 0) renumberPlaylistItems(db, id);
    touchUpdatedAt(db, id, now);
    return { removed, itemCount: countPlaylistItems(db, id) };
  });
}

/** Removes the item at a stored position (keyboard path); `removed: 0` when out of range. */
export function removePlaylistItemAt(
  db: DatabaseHandle,
  playlistId: number,
  index: number,
  now: number = Date.now(),
): PlaylistItemChangeResult | null {
  const id = requireId(playlistId, "playlistId");
  if (!isFiniteInteger(index) || index < 0) {
    throw new PlaylistError("INVALID_REQUEST", "index must be a non-negative integer");
  }
  if (!playlistExists(db, id)) return null;
  const row = db
    .prepare<{ id: number }>(
      `SELECT id FROM playlist_items WHERE playlist_id = :id
       ORDER BY position ASC, id ASC LIMIT 1 OFFSET :index`,
    )
    .get({ id, index });
  if (!row) return { removed: 0, itemCount: countPlaylistItems(db, id) };
  return removePlaylistItems(db, id, [Number(row.id)], now);
}

/** Moves one item to a target position (clamped), renumbering the whole playlist. */
export function movePlaylistItem(
  db: DatabaseHandle,
  playlistId: number,
  itemId: number,
  toIndex: number,
  now: number = Date.now(),
): PlaylistMoveResult | null {
  const id = requireId(playlistId, "playlistId");
  const movedItemId = requireId(itemId, "itemId");
  if (!isFiniteInteger(toIndex)) throw new PlaylistError("INVALID_REQUEST", "toIndex must be an integer");
  const target = Math.trunc(toIndex);

  return db.transaction(() => {
    if (!playlistExists(db, id)) return null;
    const ordered = db
      .prepare<{ id: number }>(
        "SELECT id FROM playlist_items WHERE playlist_id = :id ORDER BY position ASC, id ASC",
      )
      .all({ id })
      .map((row) => Number(row.id));
    const fromIndex = ordered.indexOf(movedItemId);
    if (fromIndex === -1) return { ok: false, itemCount: ordered.length };

    const clampedTarget = clampIndex(target, 0, Math.max(0, ordered.length - 1));
    if (clampedTarget !== fromIndex) {
      ordered.splice(fromIndex, 1);
      ordered.splice(clampedTarget, 0, movedItemId);
      const update = db.prepare(
        "UPDATE playlist_items SET position = :position WHERE id = :itemId AND playlist_id = :id",
      );
      ordered.forEach((orderedItemId, position) => {
        update.run({ position, itemId: orderedItemId, id });
      });
    }
    touchUpdatedAt(db, id, now);
    return { ok: true, itemCount: ordered.length };
  });
}

/** Ids from `tracks` that really exist; unknown ids are dropped rather than FK-failing. */
function findExistingTrackIds(db: DatabaseHandle, trackIds: readonly number[]): Set<number> {
  const found = new Set<number>();
  for (const chunk of chunks(trackIds)) {
    if (chunk.length === 0) continue;
    const params: Record<string, DbValue> = {};
    const placeholders = chunk.map((trackId, index) => {
      const key = `track${index}`;
      params[key] = trackId;
      return `:${key}`;
    });
    const rows = db
      .prepare<{ id: number }>(`SELECT id FROM tracks WHERE id IN (${placeholders.join(", ")})`)
      .all(params);
    for (const row of rows) found.add(Number(row.id));
  }
  return found;
}

function clampIndex(value: number | undefined, min: number, max: number): number {
  if (value === undefined || !isFiniteInteger(value)) return max;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * A free name based on `base`: `base`, `base (2)`, `base (3)`… Importing the same file
 * twice therefore creates two playlists instead of failing with NAME_TAKEN.
 */
export function nextAvailablePlaylistName(db: DatabaseHandle, base: string, maxAttempts = 100): string {
  const clean = normalizePlaylistName(base.slice(0, MAX_PLAYLIST_NAME - 8));
  if (clean.length === 0) throw new PlaylistError("INVALID_REQUEST", "playlist name cannot be empty");
  if (findPlaylistIdByName(db, clean) === null) return clean;
  for (let attempt = 2; attempt <= maxAttempts; attempt += 1) {
    const candidate = `${clean} (${attempt})`;
    if (findPlaylistIdByName(db, candidate) === null) return candidate;
  }
  throw new PlaylistError("NAME_TAKEN", `no available playlist name based on "${clean}"`);
}
