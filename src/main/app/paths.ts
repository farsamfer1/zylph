import { app } from "electron";
import { join } from "node:path";
import { databasePath, resolveUserDataDir } from "../db/open";

/**
 * Every filesystem location the app writes to. `ZYLP_USER_DATA_DIR` wins when set so
 * tests, e2e runs and a portable mode never touch the real profile.
 */
export interface AppPaths {
  userDataDir: string;
  databaseFile: string;
  artCacheDir: string;
}

export function resolveAppPaths(): AppPaths {
  const userDataDir = resolveUserDataDir(app.getPath("userData"));
  return {
    userDataDir,
    databaseFile: databasePath(userDataDir),
    artCacheDir: join(userDataDir, "cache", "art"),
  };
}
