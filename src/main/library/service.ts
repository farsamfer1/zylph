/**
 * The data layer's app-facing facade: one SQLite connection for the main process (UI reads
 * and small writes), the art cache, and the scanner. Electron-free so `test/unit/db` and
 * `test/unit/library` can exercise the exact code the IPC handlers call.
 *
 * Wiring in the app (owned by the IPC layer):
 *   const library = createLibraryService({ userDataDir: app.getPath("userData") });
 *   // expose queryRoots/tracks/albums/artists/search/getStats -> library.*
 *   // scan.start -> library.scanner.start(); relay library.scanner.onProgress to scan.progress
 *   const scanner = new Scanner({ ..., workerFactory: createScanWorker });  // see nodeWorkerHost.ts
 */
import { existsSync, statSync } from "node:fs";
import type { LibraryStats } from "../../shared/types/app";
import type { AlbumDetail, AlbumPage, AlbumQuery } from "../../shared/types/album";
import type { ArtistDetail, ArtistPage, ArtistQuery } from "../../shared/types/artist";
import type { ScanRoot } from "../../shared/types/scan";
import type { SearchQuery, SearchResults } from "../../shared/types/search";
import type {
  Track,
  TrackPage,
  TrackQuery,
  TrackRemoveResult,
} from "../../shared/types/track";
import { databasePath, openDatabase, resolveUserDataDir, type DatabaseHandle } from "../db/open";
import { migrate } from "../db/migrate";
import { getAlbum, listAlbums } from "../db/queries/albums";
import { getArtist, listArtists } from "../db/queries/artists";
import { addRoot, listRoots, removeRoot } from "../db/queries/roots";
import { cleanupOrphans } from "../db/queries/scan";
import { searchLibrary } from "../db/queries/search";
import { getLibraryStats } from "../db/queries/stats";
import { getTrack, markTrackMissing, queryTracks, removeTracks as deleteTrackRows } from "../db/queries/tracks";
import { join } from "node:path";
import { ArtCache, type ArtProcessor } from "./artSink";
import { Scanner, type ScanWorkerFactory } from "./scanner";

export interface LibraryServiceOptions {
  /** `<userData>`; defaults to `ZYLP_USER_DATA_DIR` or the cwd (tests must pass one). */
  userDataDir?: string;
  /** Explicit database path; overrides `userDataDir`. */
  dbPath?: string;
  /** Explicit art cache dir; defaults to `<userData>/cache/art`. */
  artCacheDir?: string;
  workerFactory?: ScanWorkerFactory;
  artProcessor?: ArtProcessor;
  now?: () => number;
  /** Extra absolute paths the scanner must not walk (userData/cache are always added). */
  ignorePaths?: string[];
}

export class LibraryService {
  readonly dbPath: string;
  readonly artCacheDir: string;
  readonly db: DatabaseHandle;
  readonly scanner: Scanner;
  private readonly artCache: ArtCache;

  constructor(options: LibraryServiceOptions = {}) {
    const userDataDir = resolveUserDataDir(options.userDataDir ?? process.cwd());
    this.dbPath = options.dbPath ?? databasePath(userDataDir);
    this.artCacheDir = options.artCacheDir ?? join(userDataDir, "cache", "art");
    this.db = openDatabase({ path: this.dbPath });
    migrate(this.db);
    this.artCache = new ArtCache({ dir: this.artCacheDir, now: options.now });
    this.scanner = new Scanner({
      dbPath: this.dbPath,
      artCacheDir: this.artCacheDir,
      workerFactory: options.workerFactory,
      artProcessor: options.artProcessor,
      now: options.now,
      ignorePaths: [userDataDir, ...(options.ignorePaths ?? [])],
    });
  }

  queryTracks(query: TrackQuery): TrackPage {
    return queryTracks(this.db, query);
  }

  getTrack(id: number): Track | null {
    return getTrack(this.db, id);
  }

  listAlbums(query: AlbumQuery): AlbumPage {
    return listAlbums(this.db, query);
  }

  getAlbum(id: number): AlbumDetail | null {
    return getAlbum(this.db, id);
  }

  listArtists(query: ArtistQuery): ArtistPage {
    return listArtists(this.db, query);
  }

  getArtist(id: number): ArtistDetail | null {
    return getArtist(this.db, id);
  }

  search(query: SearchQuery): SearchResults {
    return searchLibrary(this.db, query);
  }

  getStats(): LibraryStats {
    return getLibraryStats(this.db, { dbPath: this.dbPath });
  }

  /** Play-time discovery; the next successful scan clears it. */
  markTrackMissing(id: number): boolean {
    return markTrackMissing(this.db, id);
  }

  /**
   * Explicit user action: removes track rows from the index. Files on disk are never touched;
   * playlist items and play history that reference the rows cascade away with them. The now
   * orphaned albums/artists/art rows are cleaned up, and cached cover files are unlinked.
   */
  async removeTracks(ids: readonly number[]): Promise<TrackRemoveResult> {
    const outcome = this.db.transaction(() => {
      const removed = deleteTrackRows(this.db, ids);
      if (removed === 0) {
        return { removed: 0, albumsRemoved: 0, artistsRemoved: 0, artRelPaths: [] as string[] };
      }
      const cleanup = cleanupOrphans(this.db);
      return {
        removed,
        albumsRemoved: cleanup.albumsRemoved,
        artistsRemoved: cleanup.artistsRemoved,
        artRelPaths: cleanup.artRelPaths,
      };
    });
    if (outcome.artRelPaths.length > 0) await this.artCache.remove(outcome.artRelPaths);
    return {
      removed: outcome.removed,
      albumsRemoved: outcome.albumsRemoved,
      artistsRemoved: outcome.artistsRemoved,
    };
  }

  listRoots(): ScanRoot[] {
    return listRoots(this.db).map((root) => {
      const available = existsSync(root.path);
      let isFile = false;
      if (available) {
        try {
          isFile = statSync(root.path).isFile();
        } catch {
          isFile = false;
        }
      }
      return { ...root, available, isFile };
    });
  }

  addRoot(path: string): ScanRoot {
    return addRoot(this.db, path, Date.now());
  }

  /**
   * Removes a scan root and everything indexed under it (tracks cascade; playlist items,
   * history and favorites cascade from those rows). Albums/artists/art that only that root
   * referenced are cleaned up here, and their cached cover files unlinked.
   */
  async removeRoot(id: number): Promise<boolean> {
    // Deleting the root row under a live scan makes the worker's next upsert fail its
    // foreign key and leaves the index half-written. Cancel the run and let it settle first.
    if (this.scanner.getStatus().state !== "idle") {
      this.scanner.cancel();
      await this.scanner.waitForIdle().catch(() => undefined);
    }
    const removed = removeRoot(this.db, id);
    if (!removed) return false;
    const cleanup = this.db.transaction(() => cleanupOrphans(this.db));
    if (cleanup.artRelPaths.length > 0) await this.artCache.remove(cleanup.artRelPaths);
    return true;
  }

  /** Absolute path for `shell.showItemInFolder` / the `zylph-media://track/<id>` handler. */
  trackFilePath(id: number): string | null {
    const row = this.db.prepare<{ path: string }>("SELECT path FROM tracks WHERE id = :id").get({ id });
    return row?.path ?? null;
  }

  /** Absolute path for the `zylph-media://art/<id>` handler. */
  artFilePath(artId: number): string | null {
    const row = this.db.prepare<{ rel_path: string }>("SELECT rel_path FROM art WHERE id = :id").get({
      id: artId,
    });
    return row ? join(this.artCacheDir, row.rel_path) : null;
  }

  close(): void {
    this.scanner.close();
    try {
      this.db.close();
    } catch {
      /* already closed by scanner.close in tests */
    }
  }
}

export function createLibraryService(options: LibraryServiceOptions = {}): LibraryService {
  return new LibraryService(options);
}
