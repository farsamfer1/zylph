import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  migrateLegacyProfile,
  PROFILE_DIR,
  LEGACY_PROFILE_DIR,
} from "../../../src/main/app/profileMigration";

/**
 * The app used to be called "Timbre", so an existing library lives in `<appData>/Timbre`.
 * The rename must carry that profile (database, WAL, artwork cache, Chromium storage) over
 * exactly once, and must never touch a live Zylph profile.
 */

const dirs: string[] = [];

function appData(): string {
  const dir = mkdtempSync(join(tmpdir(), "zylph-migration-"));
  dirs.push(dir);
  return dir;
}

function seedLegacyProfile(root: string): string {
  const legacy = join(root, LEGACY_PROFILE_DIR);
  mkdirSync(join(legacy, "cache", "art", "ab"), { recursive: true });
  writeFileSync(join(legacy, "timbre.db"), "index");
  writeFileSync(join(legacy, "timbre.db-wal"), "wal");
  writeFileSync(join(legacy, "cache", "art", "ab", "hash.jpg"), "art");
  return legacy;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("profile migration", () => {
  it("moves a pre-rename profile and renames the database and its WAL", () => {
    const root = appData();
    seedLegacyProfile(root);

    const result = migrateLegacyProfile({ appDataDir: root });

    expect(result.migrated).toBe(true);
    expect(result.databaseRenamed).toBe(true);
    expect(existsSync(join(root, LEGACY_PROFILE_DIR))).toBe(false);
    const target = join(root, PROFILE_DIR);
    expect(readFileSync(join(target, "zylph.db"), "utf8")).toBe("index");
    expect(readFileSync(join(target, "zylph.db-wal"), "utf8")).toBe("wal");
    // Cached artwork moves with the directory: the database references it by relative path.
    expect(readFileSync(join(target, "cache", "art", "ab", "hash.jpg"), "utf8")).toBe("art");
    expect(existsSync(join(target, "timbre.db"))).toBe(false);
  });

  it("does nothing when there is no pre-rename profile", () => {
    const root = appData();
    const result = migrateLegacyProfile({ appDataDir: root });
    expect(result.migrated).toBe(false);
    expect(result.databaseRenamed).toBe(false);
    expect(existsSync(join(root, PROFILE_DIR))).toBe(false);
  });

  it("never merges into an existing Zylph profile", () => {
    const root = appData();
    seedLegacyProfile(root);
    mkdirSync(join(root, PROFILE_DIR), { recursive: true });
    writeFileSync(join(root, PROFILE_DIR, "zylph.db"), "current");

    const result = migrateLegacyProfile({ appDataDir: root });

    expect(result.migrated).toBe(false);
    expect(readFileSync(join(root, PROFILE_DIR, "zylph.db"), "utf8")).toBe("current");
    // The old directory is left alone for a human to inspect rather than deleted under them.
    expect(existsSync(join(root, LEGACY_PROFILE_DIR, "timbre.db"))).toBe(true);
  });

  it("is idempotent", () => {
    const root = appData();
    seedLegacyProfile(root);
    expect(migrateLegacyProfile({ appDataDir: root }).migrated).toBe(true);
    expect(migrateLegacyProfile({ appDataDir: root }).migrated).toBe(false);
    expect(readFileSync(join(root, PROFILE_DIR, "zylph.db"), "utf8")).toBe("index");
  });
});
