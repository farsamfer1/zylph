import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Playwright global setup: make sure the Electron app is built before any spec launches it.
 *
 * `_electron.launch({ args: ["."] })` runs `out/main/index.js` from package.json `main`,
 * so a missing or stale build is the #1 confusing e2e failure. Building here keeps
 * `xvfb-run -a npx playwright test` a one-command gate (the build is a small Vite build,
 * ~150 ms, so rebuilding every run is cheap and removes a whole class of false results).
 *
 * `ZYLP_E2E_SKIP_BUILD=1` skips the rebuild when you intentionally want to test an
 * existing `out/` (e.g. a packaged preview).
 */

const ROOT = process.cwd();
const ARTIFACTS = join(ROOT, "artifacts");
const OUTPUTS = ["out/main/index.js", "out/preload/index.js", "out/renderer/index.html"];

function assertBuilt(): void {
  const missing = OUTPUTS.filter((file) => !existsSync(join(ROOT, file)));
  if (missing.length > 0) {
    throw new Error(
      `[zylph-e2e] app is not built (missing: ${missing.join(", ")}). ` +
        `Run \`npx electron-vite build\` or drop ZYLP_E2E_SKIP_BUILD=1.`,
    );
  }
}

export default function globalSetup(): void {
  mkdirSync(ARTIFACTS, { recursive: true });

  if (process.env.ZYLP_E2E_SKIP_BUILD === "1") {
    assertBuilt();
    console.log("[zylph-e2e] ZYLP_E2E_SKIP_BUILD=1 — using existing out/");
    return;
  }

  const startedAt = Date.now();
  const bin = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "electron-vite.cmd" : "electron-vite");
  try {
    execFileSync(bin, ["build"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, NODE_ENV: "production" },
    });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    throw new Error(
      `[zylph-e2e] \`electron-vite build\` failed — fix the build before e2e:\n` +
        `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`,
    );
  }

  assertBuilt();
  console.log(`[zylph-e2e] built app in ${Date.now() - startedAt} ms (out/)`);
}
