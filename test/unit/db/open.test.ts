import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONNECTION_PRAGMAS,
  databaseBytes,
  databasePath,
  isDriverAvailable,
  openDatabase,
  pickDriver,
  resolveUserDataDir,
} from "../../../src/main/db/open";
import { migrate } from "../../../src/main/db/migrate";
import { createTempWorkspace } from "../../fixtures/harness";
import { seedTrack } from "../../fixtures/dbSeed";

describe("connection factory", () => {
  it("creates the parent directory and applies the documented pragmas", async () => {
    const workspace = await createTempWorkspace();
    try {
      const dbPath = join(workspace.userDataDir, "nested", "zylph.db");
      const db = openDatabase({ path: dbPath });
      try {
        expect(db.driver).toBe("better-sqlite3");
        const journal = db.pragma("journal_mode") as Array<{ journal_mode: string }>;
        expect(journal[0]?.journal_mode).toBe("wal");
        const foreignKeys = db.pragma("foreign_keys") as Array<{ foreign_keys: number }>;
        expect(foreignKeys[0]?.foreign_keys).toBe(1);
        expect(CONNECTION_PRAGMAS).toContain("busy_timeout = 5000");
        expect(databaseBytes(dbPath)).toBeGreaterThan(0);
      } finally {
        db.close();
      }
      expect(db.open).toBe(false);
    } finally {
      await workspace.cleanup();
    }
  });

  it("rolls a transaction back on throw and supports nesting", async () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, value TEXT)");
      expect(() =>
        db.transaction(() => {
          db.prepare("INSERT INTO t(value) VALUES ('outer')").run();
          try {
            db.transaction(() => {
              db.prepare("INSERT INTO t(value) VALUES ('inner')").run();
              throw new Error("rollback inner");
            });
          } catch {
            /* expected */
          }
          throw new Error("rollback outer");
        }),
      ).toThrow("rollback outer");
      expect(db.prepare<{ count: number }>("SELECT count(*) AS count FROM t").get()?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  it("honours foreign_keys=ON for cascades", () => {
    const db = openDatabase({ path: ":memory:" });
    try {
      db.exec("CREATE TABLE parent(id INTEGER PRIMARY KEY)");
      db.exec("CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id) ON DELETE CASCADE)");
      expect(() => db.prepare("INSERT INTO child(parent_id) VALUES (42)").run()).toThrow(/FOREIGN KEY/);
      db.prepare("INSERT INTO parent(id) VALUES (1)").run();
      db.prepare("INSERT INTO child(parent_id) VALUES (1)").run();
      db.prepare("DELETE FROM parent WHERE id = 1").run();
      expect(db.prepare<{ count: number }>("SELECT count(*) AS count FROM child").get()?.count).toBe(0);
    } finally {
      db.close();
    }
  });

  it("opens a read-only connection that cannot write", async () => {
    const workspace = await createTempWorkspace();
    try {
      const writer = openDatabase({ path: workspace.dbPath });
      migrate(writer);
      writer.close();
      const reader = openDatabase({ path: workspace.dbPath, readonly: true });
      try {
        expect(reader.prepare<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value).toBe(
          "1",
        );
        expect(() => reader.exec("CREATE TABLE nope(x)")).toThrow();
      } finally {
        reader.close();
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it("selects a driver and reports availability", () => {
    expect(isDriverAvailable("better-sqlite3")).toBe(true);
    expect(pickDriver()).toBe("better-sqlite3");
    expect(pickDriver("node:sqlite")).toBe(isDriverAvailable("node:sqlite") ? "node:sqlite" : "better-sqlite3");
  });

  it("resolves the userData dir from ZYLP_USER_DATA_DIR first", () => {
    const previous = process.env.ZYLP_USER_DATA_DIR;
    try {
      process.env.ZYLP_USER_DATA_DIR = "/tmp/zylph-env-test";
      expect(resolveUserDataDir("/fallback")).toBe("/tmp/zylph-env-test");
      delete process.env.ZYLP_USER_DATA_DIR;
      expect(resolveUserDataDir("/fallback")).toBe("/fallback");
    } finally {
      if (previous === undefined) delete process.env.ZYLP_USER_DATA_DIR;
      else process.env.ZYLP_USER_DATA_DIR = previous;
    }
    expect(databasePath("/data")).toBe(join("/data", "zylph.db"));
  });
});

const nodeSqliteAvailable = isDriverAvailable("node:sqlite");

describe("node:sqlite fallback driver", () => {
  it.skipIf(!nodeSqliteAvailable)("runs the canonical schema and FTS through the adapter", () => {
    const db = openDatabase({ path: ":memory:", driver: "node:sqlite" });
    try {
      expect(db.driver).toBe("node:sqlite");
      migrate(db);
      db.exec("INSERT INTO scan_roots(path, added_at) VALUES ('/music', 1)");
      seedTrack(db, { rootId: 1, path: "/music/a.flac", title: "Glass", artist: "Hania Rani", album: "Esja" });
      expect(db.prepare("SELECT rowid FROM tracks_fts WHERE tracks_fts MATCH 'gla*'").all()).toHaveLength(1);
      expect(() =>
        db.transaction(() => {
          db.prepare("UPDATE tracks SET title = 'Nope'").run();
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(db.prepare<{ title: string }>("SELECT title FROM tracks").get()?.title).toBe("Glass");
    } finally {
      db.close();
    }
  });
});
