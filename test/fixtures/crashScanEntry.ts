/**
 * Child-process entry for the crash test: runs a real scan against a fixture library and
 * keeps running until the parent kills the process. Bundled by the test with Vite so that
 * Vite-only imports (`./schema.sql?raw`) resolve exactly as they do in the app build.
 */
import { openDatabase } from "../../src/main/db/open";
import { migrate } from "../../src/main/db/migrate";
import { addRoot, listRoots } from "../../src/main/db/queries/roots";
import { Scanner } from "../../src/main/library/scanner";

async function main(): Promise<void> {
  const dbPath = process.env.ZYLP_CHILD_DB as string;
  const rootPath = process.env.ZYLP_CHILD_ROOT as string;
  const cacheDir = process.env.ZYLP_CHILD_CACHE as string;
  const userDataDir = process.env.ZYLP_CHILD_USERDATA as string;
  const batchSize = Number(process.env.ZYLP_CHILD_BATCH ?? "25");
  const db = openDatabase({ path: dbPath });
  migrate(db);
  if (listRoots(db).length === 0) addRoot(db, rootPath, Date.now());
  db.close();
  const scanner = new Scanner({
    dbPath,
    artCacheDir: cacheDir,
    batchSize,
    ignorePaths: [userDataDir],
  });
  process.stdout.write("started\n");
  await scanner.run({ full: true });
  process.stdout.write("finished\n");
}

void main();
