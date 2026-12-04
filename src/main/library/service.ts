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
import type { Track, TrackPage, TrackQuery } from "../../shared/types/track";
import { databasePath, openDatabase, resolveUserDataDir, type DatabaseHandle } from "../db/open";
import { migrate } from "../db/migrate";
import { getAlbum, listAlbums } from "../db/queries/albums";
import { getArtist, listArtists } from "../db/queries/artists";
import { addRoot, listRoots, removeRoot } from "../db/queries/roots";
import { searchLibrary } from "../db/queries/search";
import { getLibraryStats } from "../db/queries/stats";
import { getTrack, markTrackMissing, queryTracks } from "../db/queries/tracks";
import { join } from "node:path";
import type { ArtProcessor } from "./artSink";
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

  constructor(options: LibraryServiceOptions = {}) {
    const userDataDir = resolveUserDataDir(options.userDataDir ?? process.cwd());
    this.dbPath = options.dbPath ?? databasePath(userDataDir);
    this.artCacheDir = options.artCacheDir ?? join(userDataDir, "cache", "art");
    this.db = openDatabase({ path: this.dbPath });
    migrate(this.db);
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

  removeRoot(id: number): boolean {
    return removeRoot(this.db, id);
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
