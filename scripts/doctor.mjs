#!/usr/bin/env node
/**
 * Zylph doctor — one command to check what the installed app would find.
 *
 * The headless harness proves the app in a container; this script proves the *machine*: build
 * outputs, release artifacts, the real profile's index integrity, and whether audio/display are
 * actually available. It exits non-zero when something a user should fix is broken.
 *
 *   node scripts/doctor.mjs
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const root = process.cwd();
const problems = [];
const notes = [];

const ok = (label, detail = "") => console.log(`  ok    ${label}${detail ? `  ${detail}` : ""}`);
const warn = (label, detail = "") => {
  notes.push(label);
  console.log(`  note  ${label}${detail ? `  ${detail}` : ""}`);
};
const fail = (label, detail = "") => {
  problems.push(label);
  console.log(`  FAIL  ${label}${detail ? `  ${detail}` : ""}`);
};

const formatBytes = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);

console.log("\nZylph doctor\n");

// ---- runtime -------------------------------------------------------------------------------
console.log("runtime");
ok("node", `${process.version} (${process.platform}/${process.arch})`);
const major = Number(process.versions.node.split(".")[0]);
if (major < 22) warn("node is older than 22; the package scripts assume 22+");

// ---- build outputs -------------------------------------------------------------------------
console.log("\nbuild");
const outputs = ["out/main/index.js", "out/preload/index.js", "out/renderer/index.html"];
for (const output of outputs) {
  if (existsSync(join(root, output))) {
    ok(output, formatBytes(statSync(join(root, output)).size));
  } else {
    fail(`${output} missing`, "run `npm run build`");
  }
}

// ---- release artifacts ---------------------------------------------------------------------
console.log("\nrelease artifacts");
const releaseDir = join(root, "release");
const artifacts = existsSync(releaseDir)
  ? readdirSync(releaseDir).filter((name) => /\.(AppImage|deb)$/.test(name))
  : [];
if (artifacts.length === 0) {
  warn("no packaged artifacts", "run `npm run package`");
} else {
  for (const name of artifacts) {
    const path = join(releaseDir, name);
    ok(name, `${formatBytes(statSync(path).size)}  sha256:${sha256(path)}…`);
  }
}

// ---- profile index -------------------------------------------------------------------------
console.log("\nlibrary index");
const configDir = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
// The last two entries are the pre-rename ("Timbre") profile: the app migrates it on first
// launch, but doctor should still be able to read it before that happens.
const candidates = [
  [process.env.ZYLP_USER_DATA_DIR, "zylph.db"],
  [join(configDir, "Zylph"), "zylph.db"],
  [join(configDir, "zylph"), "zylph.db"],
  [join(configDir, "Timbre"), "timbre.db"],
  [join(configDir, "timbre"), "timbre.db"],
].filter(([dir]) => Boolean(dir));
const found = candidates.find(([dir, file]) => existsSync(join(dir, file)));
const profile = found?.[0];
const dbFile = found?.[1] ?? "zylph.db";
if (profile === undefined) {
  warn("no library index found", "open Zylph once and add a folder");
} else {
  const dbPath = join(profile, dbFile);
  ok("profile", profile);
  if (dbFile === "timbre.db") {
    warn("pre-rename profile", "launch Zylph once and it will migrate this index automatically");
  }
  ok("index size", formatBytes(statSync(dbPath).size));
  try {
    const Database = require("better-sqlite3");
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const integrity = db.prepare("PRAGMA integrity_check").get()?.integrity_check;
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (integrity === "ok") ok("integrity_check", "ok");
    else fail("integrity_check", String(integrity));

    // The expected version lives in migrate.ts; a profile from an older release is fine —
    // the app migrates it forward on the next launch (forward-only).
    const migrateSource = readFileSync(join(root, "src/main/db/migrate.ts"), "utf8");
    const expected = Number(/export const SCHEMA_VERSION = (\d+);/.exec(migrateSource)?.[1] ?? 0);
    if (version === expected) {
      ok("schema version", String(version));
    } else if (version < expected) {
      warn(`schema version ${version} (app will migrate to ${expected} on next launch)`);
    } else {
      fail(`schema version ${version} is newer than this build (${expected})`);
    }

    const hasTable = db
      .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get("favorites");
    const counts = db
      .prepare(
        `SELECT (SELECT count(*) FROM tracks WHERE missing = 0) AS tracks,
                (SELECT count(*) FROM albums) AS albums,
                (SELECT count(*) FROM artists) AS artists,
                (SELECT count(*) FROM playlists) AS playlists,
                (SELECT count(*) FROM ${hasTable ? "favorites" : "(SELECT NULL WHERE 0)"}) AS loved,
                (SELECT count(*) FROM tracks WHERE missing = 1) AS missing`,
      )
      .get();
    console.log(
      `        tracks ${counts.tracks} · albums ${counts.albums} · artists ${counts.artists} · ` +
        `playlists ${counts.playlists} · loved ${counts.loved} · missing ${counts.missing}`,
    );
    db.close();
  } catch (error) {
    fail("index could not be read", error instanceof Error ? error.message : String(error));
  }
}

// ---- environment ---------------------------------------------------------------------------
console.log("\nenvironment");
const hasDisplay = Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
if (hasDisplay) ok("display", process.env.WAYLAND_DISPLAY ? "wayland" : "x11");
else warn("no DISPLAY", "the app needs a session");
const hasAudioDevice = existsSync("/dev/snd") || existsSync("/run/user/" + String(process.getuid?.() ?? "") + "/pulse");
if (hasAudioDevice) {
  ok("audio device", "present");
} else {
  warn("no audio device visible", "playback will start but stay silent in this shell");
}

// ---- summary -------------------------------------------------------------------------------
console.log("\nnext steps");
console.log("  1. Listen (~20 min): masked seam on a gapless album, crossfade at 5 s and 12 s,");
console.log("     EQ +6 dB at 62 Hz, ReplayGain track vs album, one FLAC and one MP3, unplug headphones.");
console.log("  2. Use it for an hour: keyboard only first (⌘K, arrows, space, j/k, f, q/e), then mouse only.");
console.log("  3. Install: sudo dpkg -i release/*.deb  (or run the AppImage), then tray, media keys, mini player.");
console.log("\n" + (problems.length === 0 ? "doctor: all checks passed" : `doctor: ${problems.length} problem(s) above`));
process.exit(problems.length === 0 ? 0 : 1);
