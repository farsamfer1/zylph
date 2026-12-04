/**
 * Playlist domain types.
 *
 * One deliberate deviation from the doc's sketch: a playlist item is never silently
 * dropped because its track left the index. The item carries `trackId` and `missing`;
 * `track` is the joined `Track` (with its own `track.missing` flag) or `null` only when
 * the row is gone from the index entirely. `missing` is therefore authoritative for the
 * UI — an unavailable item is rendered as missing, not skipped.
 *
 * Positions are contiguous from 0 in stored order. Limits are clamped in
 * `db/queries/limits.ts`, exactly like every other list endpoint.
 */
import type { EpochMs, Id, Page } from "./common";
import type { Track } from "./track";

export interface PlaylistSummary {
  id: Id;
  name: string;
  /** Items in the playlist, including items whose track is missing. */
  itemCount: number;
  /** Sum of `duration_ms` for items whose track is still available (from the index). */
  durationMs: number;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface PlaylistItem {
  /** Stable item identity: survives reordering (unlike `position`). */
  itemId: Id;
  /** Stored order, 0-based and contiguous within the playlist. */
  position: number;
  trackId: Id;
  /** `null` only when the track row is no longer in the index at all. */
  track: Track | null;
  /** True when the track is gone from the index or flagged `missing` — render it, never hide it. */
  missing: boolean;
}

export type PlaylistPage = Page<PlaylistSummary>;

export interface PlaylistListQuery {
  offset: number;
  limit: number;
}

export interface PlaylistItemsQuery {
  playlistId: Id;
  offset: number;
  limit: number;
}

export interface PlaylistItemsPage extends Page<PlaylistItem> {
  playlistId: Id;
}

/** `playlist.get`: the summary plus one ordered page of items. */
export interface PlaylistDetail {
  playlist: PlaylistSummary;
  items: PlaylistItemsPage;
}

export interface PlaylistCreateRequest {
  name: string;
}

export interface PlaylistRenameRequest {
  playlistId: Id;
  name: string;
}

export interface PlaylistRefRequest {
  playlistId: Id;
}

export interface PlaylistAddTracksRequest {
  playlistId: Id;
  /** Caller order is preserved; ids already in the playlist are skipped, not duplicated. */
  trackIds: readonly Id[];
  /** Insertion point (0 = before the first item). Omit to append. */
  atIndex?: number;
}

export interface PlaylistRemoveItemsRequest {
  playlistId: Id;
  /** Remove these items by their stable id. Mutually exclusive with `index`. */
  itemIds?: readonly Id[];
  /** Remove the item currently at this stored position (keyboard/tooling path). */
  index?: number;
}

export interface PlaylistMoveItemRequest {
  playlistId: Id;
  itemId: Id;
  /** Target stored position; clamped to the current item count. */
  toIndex: number;
}

export interface PlaylistTrackChangeResult {
  /** Items actually inserted (duplicates and unknown ids are not). */
  added: number;
  /** Requested entries not inserted: already present, unknown, or repeated in the request. */
  skipped: number;
  itemCount: number;
}

export interface PlaylistItemChangeResult {
  removed: number;
  itemCount: number;
}

export interface PlaylistMoveResult {
  /** False when the item id is not in this playlist (nothing was written). */
  ok: boolean;
  itemCount: number;
}

export interface PlaylistClearResult {
  removed: number;
  itemCount: number;
}

export interface PlaylistDeleteResult {
  deleted: boolean;
}

export interface PlaylistImportM3uRequest {
  /** Append into an existing playlist instead of creating one. */
  playlistId?: Id;
  /** Name for the created playlist; defaults to the m3u file name. */
  name?: string;
}

export interface PlaylistImportM3uResult {
  canceled: boolean;
  /** The playlist that was created or appended to; `null` when the dialog was canceled. */
  playlistId: Id | null;
  /** Entries matched to indexed tracks and appended. */
  imported: number;
  /** Entries whose path is not in the index — reported, never invented as rows. */
  unresolved: number;
  /** Entries matched but not appended: duplicates within the file or already in the playlist. */
  skipped: number;
  itemCount: number;
}

export interface PlaylistExportM3uRequest {
  playlistId: Id;
}

export interface PlaylistExportM3uResult {
  canceled: boolean;
  /** Absolute path of the file the user chose; null when canceled. */
  path: string | null;
  /** Entries written (all items whose track is still in the index). */
  written: number;
  /** Items omitted because their track row is gone and no path exists in the index. */
  skipped: number;
}
