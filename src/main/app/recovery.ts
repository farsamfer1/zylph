import { existsSync, renameSync } from "node:fs";
import type { AppPaths } from "./paths";

/**
 * Startup recovery for the library index.
 *
 * The index is derived data: every row can be rebuilt from the files. So when SQLite cannot
 * open it (corrupt file, truncated WAL, a migration that cannot apply), the right move is to
 * move it aside and start a fresh one — never to refuse to launch, and never to touch the
 * user's audio files. The quarantined copy is kept so a bug report can still recover it.
 */

export interface RecoveryNotice {
  /** Absolute path of the quarantined index file. */
  quarantinedPath: string;
  /** The original error, for the log and the Settings note. */
  reason: string;
  at: number;
}

export interface RecoveredService<T> {
  service: T;
  recovery: RecoveryNotice | null;
}

export class IndexRecoveryError extends Error {
  constructor(cause: string) {
    super(`The library index could not be opened and could not be rebuilt: ${cause}`);
    this.name = "IndexRecoveryError";
  }
}

const isRecoverable = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  // SQLite corruption/migration failures are exactly the cases derived data can fix itself.
  return /corrupt|not a database|malformed|schema version|migration failed/i.test(message);
};

export function quarantineDatabase(paths: AppPaths, now: number = Date.now()): string | null {
  if (!existsSync(paths.databaseFile)) return null;
  const suffix = `.corrupt-${now}`;
  const target = `${paths.databaseFile}${suffix}`;
  try {
    renameSync(paths.databaseFile, target);
  } catch {
    return null;
  }
  // WAL/SHM sidecars belong to the file that was just moved aside.
  for (const sidecar of ["-wal", "-shm"]) {
    const source = `${paths.databaseFile}${sidecar}`;
    if (existsSync(source)) {
      try {
        renameSync(source, `${target}${sidecar}`);
      } catch {
        // A sidecar that cannot move is harmless: SQLite will not see the main file.
      }
    }
  }
  return target;
}

/**
 * Opens the service; on a recoverable failure quarantines the index and opens a fresh one.
 * Any other failure (permissions, disk full) is surfaced instead of silently rebuilding.
 */
export function openWithRecovery<T>(
  paths: AppPaths,
  open: () => T,
  now: number = Date.now(),
): RecoveredService<T> {
  try {
    return { service: open(), recovery: null };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error("[zylph] library index could not be opened", error);
    if (!isRecoverable(error)) throw error;

    const quarantinedPath = quarantineDatabase(paths, now);
    if (quarantinedPath === null) throw new IndexRecoveryError(reason);

    // Fresh index: this must succeed, or the app has no index to work with at all.
    try {
      return {
        service: open(),
        recovery: { quarantinedPath, reason, at: now },
      };
    } catch (secondError) {
      throw new IndexRecoveryError(
        `${reason}; rebuild failed: ${secondError instanceof Error ? secondError.message : String(secondError)}`,
      );
    }
  }
}
