import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IndexRecoveryError, openWithRecovery, quarantineDatabase } from "../../../src/main/app/recovery";
import type { AppPaths } from "../../../src/main/app/paths";

/**
 * Corruption recovery: the index is derived data, so an
 * unreadable file is moved aside and rebuilt — while a real infrastructure failure must not
 * trigger a silent rebuild that discards the user's playlists and loved tracks.
 */

const dirs: string[] = [];

function paths(): AppPaths {
  const dir = mkdtempSync(join(tmpdir(), "zylph-recovery-"));
  dirs.push(dir);
  return { userDataDir: dir, databaseFile: join(dir, "zylph.db"), artCacheDir: join(dir, "art") };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("index recovery", () => {
  it("quarantines a corrupt index and opens a fresh one", () => {
    const appPaths = paths();
    writeFileSync(appPaths.databaseFile, "this is not a sqlite database");
    writeFileSync(`${appPaths.databaseFile}-wal`, "wal");

    let attempts = 0;
    const result = openWithRecovery(appPaths, () => {
      attempts += 1;
      if (attempts === 1) throw new Error("file is not a database");
      return { ok: true };
    });

    expect(result.service).toEqual({ ok: true });
    expect(attempts).toBe(2);
    expect(result.recovery?.reason).toContain("not a database");
    expect(existsSync(appPaths.databaseFile)).toBe(false);
    const files = readdirSync(appPaths.userDataDir);
    // The quarantined index plus its WAL sidecar (which also carries the .corrupt- suffix).
    expect(files.filter((name) => /^zylph\.db\.corrupt-\d+$/.test(name))).toHaveLength(1);
    expect(files.filter((name) => /^zylph\.db\.corrupt-\d+-wal$/.test(name))).toHaveLength(1);
  });

  it("does not discard the index for a non-recoverable failure", () => {
    const appPaths = paths();
    writeFileSync(appPaths.databaseFile, "real index bytes");
    expect(() =>
      openWithRecovery(appPaths, () => {
        throw new Error("disk I/O error: read-only file system");
      }),
    ).toThrow(/read-only file system/);
    expect(existsSync(appPaths.databaseFile)).toBe(true);
    expect(readdirSync(appPaths.userDataDir)).toEqual(["zylph.db"]);
  });

  it("fails clearly when there is no file to move aside", () => {
    const appPaths = paths();
    expect(() =>
      openWithRecovery(appPaths, () => {
        throw new Error("database disk image is malformed");
      }),
    ).toThrow(IndexRecoveryError);
    expect(quarantineDatabase(appPaths)).toBeNull();
  });

  it("returns the working service untouched when the index is fine", () => {
    const appPaths = paths();
    const service = { ok: true };
    const result = openWithRecovery(appPaths, () => service);
    expect(result).toEqual({ service, recovery: null });
  });
});
