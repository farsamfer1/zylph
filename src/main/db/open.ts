/**
 * SQLite connection factory and driver abstraction.
 *
 * The data layer never imports `electron`: the caller passes the database path
 * (`<userData>/zylph.db` in the app, a temp dir in tests via `ZYLP_USER_DATA_DIR`).
 *
 * Drivers:
 * - `better-sqlite3` is the primary driver. 13.x is Node-API 10, so the same prebuilt
 *   binary loads in plain Node and in Electron 45's main process / worker threads.
 * - `node:sqlite` is a drop-in fallback behind the same `DatabaseHandle` surface, in case
 *   a future Electron/Node combination loses the native module.
 */
import { createRequire } from "node:module";
import { DATABASE_FILE } from "../app/profileMigration";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export type DbDriver = "better-sqlite3" | "node:sqlite";

/** SQLite scalar values accepted as bind parameters. */
export type DbValue = null | number | bigint | string | Uint8Array;
export type BindParams = Record<string, DbValue> | DbValue[];

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface PreparedStatement<Row = unknown> {
  run(params?: BindParams): RunResult;
  get(params?: BindParams): Row | undefined;
  all(params?: BindParams): Row[];
}

export interface DatabaseHandle {
  readonly driver: DbDriver;
  readonly path: string;
  readonly open: boolean;
  exec(sql: string): void;
  prepare<Row = unknown>(sql: string): PreparedStatement<Row>;
  /** Runs `fn` inside BEGIN/COMMIT, rolling back on throw. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T;
  pragma(statement: string): unknown;
  close(): void;
}

/** Pragmas every Zylph connection applies. */
export const CONNECTION_PRAGMAS = [
  "journal_mode = WAL",
  "synchronous = NORMAL",
  "foreign_keys = ON",
  "busy_timeout = 5000",
  "temp_store = MEMORY",
  "cache_size = -65536",
  "mmap_size = 268435456",
  "wal_autocheckpoint = 1000",
] as const;

/** Pragmas that must be skipped for read-only connections (they write to the header). */
const READ_ONLY_SKIP = new Set(["journal_mode = WAL", "synchronous = NORMAL"]);

export interface OpenDatabaseOptions {
  /** Absolute path to the database file, or `:memory:` for tests. */
  path: string;
  /** Defaults to better-sqlite3. */
  driver?: DbDriver;
  readonly?: boolean;
  /** Overrides CONNECTION_PRAGMAS (tests use a smaller mmap/cache). */
  pragmas?: readonly string[];
  /** Create the parent directory if missing. Default true. */
  createDir?: boolean;
}

interface AnyStatement {
  run(...args: unknown[]): { changes?: number; lastInsertRowid?: number | bigint };
  get(...args: unknown[]): unknown;
  all(...args: unknown[]): unknown[];
}

interface BetterSqlite3Options {
  readonly?: boolean;
  fileMustExist?: boolean;
}

interface AnyDatabase {
  exec(sql: string): void;
  prepare(sql: string): AnyStatement;
  close(): void;
  readonly open?: boolean;
  pragma?(sql: string): unknown;
  transaction?<T>(fn: () => T): T;
}

const requireFromHere = createRequire(import.meta.url);

let cachedBetterSqlite3: (new (path: string, options?: BetterSqlite3Options) => AnyDatabase) | null | undefined;

/** Loads better-sqlite3 lazily so `node:sqlite`-only environments can still run. */
function loadBetterSqlite3(): (new (path: string, options?: BetterSqlite3Options) => AnyDatabase) | null {
  if (cachedBetterSqlite3 !== undefined) return cachedBetterSqlite3;
  try {
    const mod = requireFromHere("better-sqlite3") as
      | (new (path: string, options?: BetterSqlite3Options) => AnyDatabase)
      | { default: new (path: string, options?: BetterSqlite3Options) => AnyDatabase };
    cachedBetterSqlite3 = typeof mod === "function" ? mod : mod.default;
  } catch {
    cachedBetterSqlite3 = null;
  }
  return cachedBetterSqlite3;
}

interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

interface NodeSqliteOptions {
  readOnly?: boolean;
}

let cachedNodeSqlite:
  | { DatabaseSync: new (path: string, options?: NodeSqliteOptions) => NodeSqliteDatabase }
  | null
  | undefined;

function loadNodeSqlite(): { DatabaseSync: new (path: string, options?: NodeSqliteOptions) => NodeSqliteDatabase } | null {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    cachedNodeSqlite = requireFromHere("node:sqlite") as {
      DatabaseSync: new (path: string, options?: NodeSqliteOptions) => NodeSqliteDatabase;
    };
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

/** True when the given driver can be loaded in the current runtime. */
export function isDriverAvailable(driver: DbDriver): boolean {
  return driver === "better-sqlite3" ? loadBetterSqlite3() !== null : loadNodeSqlite() !== null;
}

/** Driver preference: better-sqlite3, then node:sqlite. */
export function pickDriver(preferred?: DbDriver): DbDriver {
  if (preferred && isDriverAvailable(preferred)) return preferred;
  if (isDriverAvailable("better-sqlite3")) return "better-sqlite3";
  if (isDriverAvailable("node:sqlite")) return "node:sqlite";
  throw new Error("No SQLite driver available (better-sqlite3 and node:sqlite both failed to load)");
}

/** `ZYLP_USER_DATA_DIR` wins over the caller default so tests never touch a real profile. */
export function resolveUserDataDir(fallback: string): string {
  const fromEnv = process.env.ZYLP_USER_DATA_DIR;
  return fromEnv && fromEnv.length > 0 ? fromEnv : fallback;
}

export function databasePath(userDataDir: string): string {
  return join(userDataDir, DATABASE_FILE);
}

/** Bytes used by the database: main file + WAL (missing files count as 0). */
export function databaseBytes(dbPath: string): number {
  if (dbPath === ":memory:") return 0;
  let total = 0;
  for (const suffix of ["", "-wal"]) {
    try {
      total += statSync(dbPath + suffix).size;
    } catch {
      /* not there (WAL may be checkpointed away) */
    }
  }
  return total;
}

function normalizeParams(params?: BindParams): unknown[] {
  if (params === undefined) return [];
  if (Array.isArray(params)) return params;
  return [params];
}

function wrapStatement(statement: AnyStatement): PreparedStatement {
  return {
    run(params?: BindParams): RunResult {
      const result = statement.run(...normalizeParams(params));
      return {
        changes: Number(result.changes ?? 0),
        lastInsertRowid: result.lastInsertRowid ?? 0,
      };
    },
    get(params?: BindParams): unknown {
      return statement.get(...normalizeParams(params));
    },
    all(params?: BindParams): unknown[] {
      return statement.all(...normalizeParams(params));
    },
  };
}

/** Adapter that makes `node:sqlite` look like better-sqlite3 for our purposes. */
class NodeSqliteHandle implements AnyDatabase {
  constructor(private readonly db: NodeSqliteDatabase) {}

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare(sql: string): AnyStatement {
    const statement = this.db.prepare(sql);
    return {
      run(...args: unknown[]) {
        const result = statement.run(...args);
        return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
      },
      get(...args: unknown[]) {
        return statement.get(...args);
      },
      all(...args: unknown[]) {
        return statement.all(...args);
      },
    };
  }

  close(): void {
    this.db.close();
  }
}

class OpenDatabase implements DatabaseHandle {
  readonly driver: DbDriver;
  readonly path: string;
  private db: AnyDatabase;
  private closed = false;
  private depth = 0;

  constructor(options: OpenDatabaseOptions) {
    this.driver = pickDriver(options.driver);
    this.path = options.path;
    if (this.path !== ":memory:" && options.createDir !== false) {
      mkdirSync(dirname(this.path), { recursive: true });
    }
    const readOnly = options.readonly === true;
    if (this.driver === "better-sqlite3") {
      const Database = loadBetterSqlite3();
      if (!Database) throw new Error("better-sqlite3 unavailable");
      this.db = readOnly ? new Database(this.path, { readonly: true, fileMustExist: true }) : new Database(this.path);
    } else {
      const sqlite = loadNodeSqlite();
      if (!sqlite) throw new Error("node:sqlite unavailable");
      this.db = new NodeSqliteHandle(
        readOnly ? new sqlite.DatabaseSync(this.path, { readOnly: true }) : new sqlite.DatabaseSync(this.path),
      );
    }
    const pragmas = options.pragmas ?? CONNECTION_PRAGMAS;
    for (const pragma of pragmas) {
      if (readOnly && READ_ONLY_SKIP.has(pragma)) continue;
      try {
        this.db.exec(`PRAGMA ${pragma}`);
      } catch (error) {
        // A pragma failing must never be fatal: WAL falls back to journal_mode=delete on
        // read-only media, mmap_size fails on some filesystems, etc.
        if (!readOnly) {
          throw new Error(`PRAGMA ${pragma} failed: ${(error as Error).message}`);
        }
      }
    }
  }

  get open(): boolean {
    return !this.closed;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  prepare<Row = unknown>(sql: string): PreparedStatement<Row> {
    return wrapStatement(this.db.prepare(sql)) as PreparedStatement<Row>;
  }

  pragma(statement: string): unknown {
    if (this.db.pragma) return this.db.pragma(statement);
    const row = this.db.prepare(`PRAGMA ${statement}`).get();
    return row;
  }

  transaction<T>(fn: () => T): T {
    // better-sqlite3 has savepoint-aware .transaction(); node:sqlite needs manual BEGIN.
    if (this.db.transaction) {
      const wrapped = this.db.transaction(fn) as unknown as () => T;
      return wrapped();
    }
    if (this.depth > 0) return fn();
    this.depth += 1;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back */
      }
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/** Opens a connection with Zylph's pragmas applied. */
export function openDatabase(options: OpenDatabaseOptions): DatabaseHandle {
  return new OpenDatabase(options);
}

/** Runs `schema.sql` verbatim on an in-memory connection (unit tests). */
export function openMemoryDatabase(driver?: DbDriver): DatabaseHandle {
  return openDatabase({ path: ":memory:", driver, pragmas: ["foreign_keys = ON"] });
}
