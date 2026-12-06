import type { WireResult } from "../../shared/ipc";
import type { AlbumQuery } from "../../shared/types/album";
import type { ArtistQuery } from "../../shared/types/artist";
import type {
  PlaylistAddTracksRequest,
  PlaylistExportM3uRequest,
  PlaylistImportM3uRequest,
  PlaylistCreateRequest,
  PlaylistItemsQuery,
  PlaylistMoveItemRequest,
  PlaylistRefRequest,
  PlaylistRemoveItemsRequest,
  PlaylistRenameRequest,
} from "../../shared/types/playlist";
import type { PlayHistoryEntryRequest } from "../../shared/types/history";
import type { ScanRequest } from "../../shared/types/scan";
import type { SearchResults } from "../../shared/types/search";
import type { TrackQuery } from "../../shared/types/track";

/** A failed IPC call surfaces as this, never as a silent undefined. */
export class IpcError extends Error {
  override name = "IpcError";
}

async function unwrap<T>(promise: Promise<WireResult<T>>): Promise<T> {
  const result = await promise;
  if (result.ok) return result.value;
  throw new IpcError(result.error);
}

const bridge = (): Window["zylph"] => window.zylph;

/**
 * The renderer's only door to the data layer. Views and stores call these; nothing in the
 * renderer touches `window.zylph` directly, so the contract stays in one place.
 */
export const ipc = {
  app: {
    info: () => unwrap(bridge().app.info()),
  },
  stats: () => unwrap(bridge().library.getStats()),
  tracks: (query: TrackQuery) => unwrap(bridge().library.queryTracks(query)),
  albums: {
    list: (query: AlbumQuery) => unwrap(bridge().library.listAlbums(query)),
    get: (id: number) => unwrap(bridge().library.getAlbum({ id })),
  },
  artists: {
    list: (query: ArtistQuery) => unwrap(bridge().library.listArtists(query)),
    get: (id: number) => unwrap(bridge().library.getArtist({ id })),
  },
  search: (text: string, limit?: number): Promise<SearchResults> =>
    unwrap(bridge().library.search({ text, limit })),
  playlists: {
    list: (offset = 0, limit = 100) => unwrap(bridge().playlists.list({ offset, limit })),
    get: (query: PlaylistItemsQuery) => unwrap(bridge().playlists.get(query)),
    create: (req: PlaylistCreateRequest) => unwrap(bridge().playlists.create(req)),
    rename: (req: PlaylistRenameRequest) => unwrap(bridge().playlists.rename(req)),
    remove: (req: PlaylistRefRequest) => unwrap(bridge().playlists.delete(req)),
    addTracks: (req: PlaylistAddTracksRequest) => unwrap(bridge().playlists.addTracks(req)),
    removeItem: (req: PlaylistRemoveItemsRequest) => unwrap(bridge().playlists.removeItem(req)),
    moveItem: (req: PlaylistMoveItemRequest) => unwrap(bridge().playlists.moveItem(req)),
    clear: (req: PlaylistRefRequest) => unwrap(bridge().playlists.clear(req)),
    importM3u: (req: PlaylistImportM3uRequest) => unwrap(bridge().playlists.importM3u(req)),
    exportM3u: (req: PlaylistExportM3uRequest) => unwrap(bridge().playlists.exportM3u(req)),
  },
  markMissing: (id: number) => unwrap(bridge().library.markTrackMissing({ id })),
  removeTracks: (ids: number[]) => unwrap(bridge().library.removeTracks({ ids })),
  lyrics: (id: number) => unwrap(bridge().library.readLyrics({ id })),
  relinkMissing: () => unwrap(bridge().library.relinkMissing()),
  watchStatus: () => unwrap(bridge().library.watchStatus()),
  favorites: {
    toggle: (id: number) => unwrap(bridge().library.toggleFavorite({ id })),
    list: (offset = 0, limit = 200) => unwrap(bridge().library.listFavorites({ offset, limit })),
    state: (id: number) => unwrap(bridge().library.isFavorite({ id })),
  },
  reveal: (id: number) => unwrap(bridge().library.revealTrack({ id })),
  history: {
    record: (entry: PlayHistoryEntryRequest) => unwrap(bridge().history.record(entry)),
    listRecent: (limit = 100) => unwrap(bridge().history.listRecent({ limit })),
    listMostPlayed: (limit = 100) => unwrap(bridge().history.listMostPlayed({ limit })),
  },
  roots: {
    list: () => unwrap(bridge().roots.list()),
    pickDirectory: () => unwrap(bridge().roots.pickDirectory()),
    pickFiles: () => unwrap(bridge().roots.pickFiles()),
    add: (path: string) => unwrap(bridge().roots.add({ path })),
    remove: (id: number) => unwrap(bridge().roots.remove({ id })),
  },
  scan: {
    start: (options: ScanRequest) => unwrap(bridge().scan.start(options)),
    cancel: () => unwrap(bridge().scan.cancel()),
    getStatus: () => unwrap(bridge().scan.getStatus()),
    onProgress: (handler: Parameters<Window["zylph"]["scan"]["onProgress"]>[0]) =>
      bridge().scan.onProgress(handler),
  },
};
