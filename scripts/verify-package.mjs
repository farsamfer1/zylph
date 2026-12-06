#!/usr/bin/env node
/**
 * verify-package.mjs — headless smoke test for a Zylph Linux artifact.
 *
 * Finds the packaged artifact in release/ (or takes an explicit path), proves the
 * payload is complete (resources/app.asar + the unpacked better-sqlite3 binding),
 * then boots it under Xvfb with the app's own headless screenshot hook and asserts
 * the real window painted. Exit code 0 = PASS, 1 = FAIL with the reason.
 *
 * Usage:
 *   node scripts/verify-package.mjs                 # AppImage if present, else deb
 *   node scripts/verify-package.mjs --all           # every artifact in release/
 *   node scripts/verify-package.mjs --keep          # keep temp extraction dirs
 *   node scripts/verify-package.mjs release/Zylph-0.1.0-amd64.deb
 *
 * Screenshots land in artifacts/packaging/<appimage|deb>-boot.png.
 * Needs: xvfb-run (no display), dpkg-deb (deb), FUSE-free --appimage-extract-and-run.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE_DIR = join(ROOT, "release");
const ARTIFACT_DIR = join(ROOT, "artifacts", "packaging");
const BOOT_TIMEOUT_MS = 120_000;
const MIN_SCREENSHOT_BYTES = 20_000;
const MIN_WIDTH = 800;
const MIN_HEIGHT = 400;

const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const all = argv.includes("--all");
const explicit = argv.find((arg) => !arg.startsWith("--"));

function fail(message) {
  console.error(`\nFAIL  ${message}`);
  process.exit(1);
}

function note(message) {
  console.log(`      ${message}`);
}

function human(bytes) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MiB`
    : `${(bytes / 1024).toFixed(0)} KiB`;
}

function artifactsToVerify() {
  if (explicit) {
    const path = resolve(explicit);
    if (!existsSync(path)) fail(`artifact not found: ${path}`);
    return [path];
  }
  if (!existsSync(RELEASE_DIR)) {
    fail("release/ is missing. Build first: npm run build && npx electron-builder --linux AppImage deb");
  }
  const names = readdirSync(RELEASE_DIR);
  const appImage = names.find((name) => name.endsWith(".AppImage"));
  const deb = names.find((name) => name.endsWith(".deb"));
  if (!appImage && !deb) {
    fail("no .AppImage or .deb in release/. Build first: npm run build && npx electron-builder --linux AppImage deb");
  }
  const picked = all ? [appImage, deb].filter(Boolean) : [appImage ?? deb];
  return picked.map((name) => join(RELEASE_DIR, name));
}

/** Boot the executable headlessly with the app's ZYLP_SCREENSHOT hook. */
function bootHeadlessly(label, command, args) {
  const screenshot = join(ARTIFACT_DIR, `${label}-boot.png`);
  rmSync(screenshot, { force: true });
  mkdirSync(ARTIFACT_DIR, { recursive: true });

  // Isolate the whole profile, not just the app's data dir: Chromium keeps localStorage and
  // cache under HOME, and a verification run must never touch the real user's profile.
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-verify-home-"));
  const userDataDir = join(sandboxHome, "userdata");
  const env = {
    ...process.env,
    HOME: sandboxHome,
    XDG_CONFIG_HOME: join(sandboxHome, "config"),
    XDG_CACHE_HOME: join(sandboxHome, "cache"),
    XDG_DATA_HOME: join(sandboxHome, "data"),
    ZYLP_NO_SANDBOX: "1", // container has no setuid Chromium helper
    ZYLP_SCREENSHOT: screenshot,
    ZYLP_USER_DATA_DIR: userDataDir,
  };

  // No display in CI/containers: run under a throwaway X server.
  const useXvfb = !process.env.DISPLAY;
  const bin = useXvfb ? "xvfb-run" : command;
  const binArgs = useXvfb
    ? ["-a", "-s", "-screen 0 1440x900x24", command, ...args]
    : args;

  note(`launch: ${useXvfb ? "xvfb-run -a " : ""}${basename(command)} ${args.join(" ")}`);
  const result = spawnSync(bin, binArgs, {
    env,
    encoding: "utf8",
    timeout: BOOT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";

  if (result.error?.code === "ETIMEDOUT") {
    fail(`${label} did not exit within ${BOOT_TIMEOUT_MS / 1000}s (window never became ready?)\n${stderr.slice(-2000)}`);
  }
  if (result.error) fail(`${label} could not be launched: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`${label} exited ${result.status}\n--- stdout ---\n${stdout.slice(-2000)}\n--- stderr ---\n${stderr.slice(-3000)}`);
  }
  if (!stdout.includes("[zylph] screenshot")) {
    fail(`${label} exited 0 but never reported a screenshot capture\n--- stdout ---\n${stdout.slice(-2000)}\n--- stderr ---\n${stderr.slice(-3000)}`);
  }
  if (!existsSync(screenshot)) {
    fail(`${label} reported a screenshot but ${screenshot} does not exist`);
  }

  const bytes = readFileSync(screenshot);
  const size = statSync(screenshot).size;
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!png.every((byte, i) => bytes[i] === byte)) fail(`${screenshot} is not a PNG`);
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < MIN_WIDTH || height < MIN_HEIGHT) {
    fail(`${label} window captured at ${width}x${height}, expected at least ${MIN_WIDTH}x${MIN_HEIGHT}`);
  }
  if (size < MIN_SCREENSHOT_BYTES) {
    fail(
      `${label} screenshot is only ${size} bytes at ${width}x${height} — that is a blank/white window, ` +
        `not the real UI (threshold ${MIN_SCREENSHOT_BYTES} bytes)`,
    );
  }
  rmSync(sandboxHome, { recursive: true, force: true });
  return { screenshot, size, width, height, stdout };
}

/** List app.asar entries and assert the bundles the main process loads are present. */
async function assertAsar(asarPath) {
  const required = ["out/main/index.js", "out/preload/index.js", "out/renderer/index.html", "package.json"];
  if (!existsSync(asarPath)) fail(`missing ${asarPath}`);
  let listPackage;
  try {
    const asar = await import("@electron/asar");
    listPackage = asar.listPackage ?? asar.default?.listPackage;
  } catch {
    note("(@electron/asar unavailable — skipping app.asar entry listing)");
    return;
  }
  if (typeof listPackage !== "function") return;
  const entries = new Set(listPackage(asarPath).map((entry) => entry.replace(/^[/\\]/, "")));
  const missing = required.filter((entry) => !entries.has(entry));
  if (missing.length > 0) fail(`app.asar is missing ${missing.join(", ")}`);
  note(`app.asar entries: ${entries.size} (main, preload, renderer, package.json present)`);
}

function assertNativeBinding(unpackedRoot) {
  const binding = join(unpackedRoot, "node_modules", "better-sqlite3", "prebuilds", "linux-x64.node");
  if (!existsSync(binding)) {
    fail(`better-sqlite3 native binding not unpacked from app.asar (expected ${binding})`);
  }
  note(`unpacked native binding: ${human(statSync(binding).size)}`);
}

async function verifyDeb(artifact, tmp) {
  console.log(`\n== deb: ${artifact} (${human(statSync(artifact).size)})`);

  const which = spawnSync("dpkg-deb", ["--version"], { encoding: "utf8" });
  if (which.error) fail("dpkg-deb is required to inspect the deb artifact");

  const control = spawnSync("dpkg-deb", ["-f", artifact], { encoding: "utf8" });
  if (control.status !== 0) fail(`dpkg-deb -f failed: ${control.stderr}`);
  const fields = new Map();
  for (const line of control.stdout.split("\n")) {
    const match = /^([A-Za-z-]+):\s*(.*)$/.exec(line.trim());
    if (match) fields.set(match[1].toLowerCase(), match[2]);
  }
  const expected = {
    package: "zylph",
    version: PACKAGE_VERSION,
    architecture: "amd64",
  };
  for (const [field, value] of Object.entries(expected)) {
    if (fields.get(field) !== value) {
      fail(`deb ${field} is "${fields.get(field) ?? "<missing>"}", expected "${value}"`);
    }
  }
  for (const field of ["maintainer", "section", "priority", "depends", "description"]) {
    if (!fields.get(field)) fail(`deb control file has no ${field}`);
  }
  const requiredDepends = [
    "libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6",
    "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0",
  ];
  const depends = fields.get("depends") ?? "";
  const missingDepends = requiredDepends.filter((dep) => !depends.includes(dep));
  if (missingDepends.length > 0) fail(`deb Depends is missing ${missingDepends.join(", ")}`);
  note(`control: ${fields.get("package")} ${fields.get("version")} ${fields.get("architecture")} section=${fields.get("section")} priority=${fields.get("priority")}`);
  note(`maintainer: ${fields.get("maintainer")}`);
  note(`depends: ${depends}`);

  const extracted = join(tmp, "deb");
  const extract = spawnSync("dpkg-deb", ["-x", artifact, extracted], { encoding: "utf8" });
  if (extract.status !== 0) fail(`dpkg-deb -x failed: ${extract.stderr}`);
  const resources = join(extracted, "opt", "Zylph", "resources");
  await assertAsar(join(resources, "app.asar"));
  assertNativeBinding(join(resources, "app.asar.unpacked"));
  const binary = join(extracted, "opt", "Zylph", "zylph");
  if (!existsSync(binary)) fail(`deb does not install opt/Zylph/zylph`);
  note(`installs to /opt/Zylph (${basename(binary)} present)`);

  const shot = bootHeadlessly("deb", binary, ["--no-sandbox"]);
  return shot;
}

async function verifyAppImage(artifact, tmp) {
  console.log(`\n== AppImage: ${artifact} (${human(statSync(artifact).size)})`);
  if ((statSync(artifact).mode & 0o111) === 0) fail("AppImage is not executable (chmod +x it)");

  // Extract without FUSE to inspect the payload, then boot the real launcher path.
  const extract = spawnSync(artifact, ["--appimage-extract"], {
    cwd: tmp,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (extract.status !== 0) {
    fail(`--appimage-extract failed (status ${extract.status})\n${(extract.stderr ?? "").slice(-2000)}`);
  }
  const squash = join(tmp, "squashfs-root");
  const resources = join(squash, "resources");
  await assertAsar(join(resources, "app.asar"));
  assertNativeBinding(join(resources, "app.asar.unpacked"));
  if (!existsSync(join(squash, "AppRun"))) fail("AppImage payload has no AppRun");

  const shot = bootHeadlessly("appimage", artifact, ["--appimage-extract-and-run", "--no-sandbox"]);
  return shot;
}

async function verifyOne(artifact) {
  if (!existsSync(artifact)) fail(`artifact not found: ${artifact}`);
  if (statSync(artifact).size === 0) fail(`artifact is empty: ${artifact}`);
  const tmp = mkdtempSync(join(tmpdir(), "zylph-verify-"));
  try {
    if (artifact.endsWith(".AppImage")) return await verifyAppImage(artifact, tmp);
    if (artifact.endsWith(".deb")) return await verifyDeb(artifact, tmp);
    fail(`unsupported artifact type: ${basename(artifact)} (expected .AppImage or .deb)`);
  } finally {
    if (keep) note(`temp dir kept: ${tmp}`);
    else rmSync(tmp, { recursive: true, force: true });
  }
}

const targets = artifactsToVerify();
const results = [];
for (const artifact of targets) results.push({ artifact, ...(await verifyOne(artifact)) });

console.log("\nPASS");
for (const result of results) {
  console.log(`  ${basename(result.artifact)}`);
  console.log(`    screenshot: ${result.screenshot} (${human(result.size)}, ${result.width}x${result.height})`);
}
