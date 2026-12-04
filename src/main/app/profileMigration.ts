import { cpSync, existsSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * One-time migration from the app's pre-rename identity ("Timbre") to Zylph.
 *
 * The old build named the Electron app "Timbre", so everything the app owned lived in
 * `<appData>/Timbre` — the database, the WAL, cached artwork, and the Chromium profile that
 * carries localStorage. Renaming the app moves `app.getPath("userData")` to `<appData>/Zylph`;
 * without this migration an existing library would look empty on first launch after the
 * update. The legacy names are intentionally kept here (and only here) so they can be found.
 *
 * Order matters: this must run before Electron creates anything in the new directory and
 * before the database is opened. If the new profile already contains a database, nothing is
 * touched — a real profile is never merged into or clobbered.
 */

/** Directory name the old build used (`app.setName("Timbre")`). */
export const LEGACY_PROFILE_DIR = "Timbre";
/** Database file name the old build used. */
export const LEGACY_DB_FILE = "timbre.db";
/** Directory name this build uses (`app.setName("Zylph")`). */
export const PROFILE_DIR = "Zylph";
/** Database file name this build uses. */
export const DATABASE_FILE = "zylph.db";

const DB_SUFFIXES = ["", "-wal", "-shm"] as const;

export interface ProfileMigrationResult {
  /** True when the old profile directory was moved into place. */
  migrated: boolean;
  /** True when a database file inside the profile was renamed. */
  databaseRenamed: boolean;
  from: string;
  to: string;
}

/** Renames `<profile>/timbre.db*` to `<profile>/zylph.db*` for whichever suffixes exist. */
export function renameLegacyDatabase(directory: string): boolean {
  let renamed = false;
  for (const suffix of DB_SUFFIXES) {
    const legacy = join(directory, `${LEGACY_DB_FILE}${suffix}`);
    const target = join(directory, `${DATABASE_FILE}${suffix}`);
    if (!existsSync(legacy) || existsSync(target)) continue;
    renameSync(legacy, target);
    renamed = true;
  }
  return renamed;
}

/**
 * Moves `<appData>/Timbre` to `<appData>/Zylph` (and renames the database inside) when the old
 * profile exists and the new one does not. Best-effort: the caller decides what to log, but
 * this function throws only on unexpected filesystem failures so a broken migration can be
 * reported instead of silently losing a library.
 */
export function migrateLegacyProfile(options: {
  appDataDir: string;
  legacyName?: string;
  targetName?: string;
}): ProfileMigrationResult {
  const from = join(options.appDataDir, options.legacyName ?? LEGACY_PROFILE_DIR);
  const to = join(options.appDataDir, options.targetName ?? PROFILE_DIR);
  const result: ProfileMigrationResult = { migrated: false, databaseRenamed: false, from, to };

  if (!existsSync(from)) return result;
  // An existing Zylph profile wins; never merge into a live database.
  if (existsSync(to)) return result;

  try {
    renameSync(from, to);
  } catch {
    // Cross-device moves (or a locked directory) fall back to a copy, then a clean removal.
    cpSync(from, to, { recursive: true });
    rmSync(from, { recursive: true, force: true });
  }
  result.migrated = true;
  result.databaseRenamed = renameLegacyDatabase(to);
  return result;
}
