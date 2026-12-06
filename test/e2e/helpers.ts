import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { _electron as electron, expect, type ElectronApplication, type Page } from "@playwright/test";

/**
 * Shared plumbing for the Electron e2e specs.
 *
 * The launch recipe encodes what this sandbox actually needs:
 *  - `xvfb-run -a` provides the display; Playwright adds `--no-sandbox` on Linux itself and
 *    the app adds it again from `ZYLP_NO_SANDBOX=1` (src/main/index.ts) — both are needed
 *    because this container's Chromium has no usable setuid sandbox helper.
 *  - A throwaway `HOME`/`XDG_*` gives the app a fresh profile: tests never touch the real
 *    user profile, and Chromium stops reading the developer's GTK/Xft HiDPI settings
 *    (which otherwise give a fractional devicePixelRatio and non-reproducible screenshots).
 */

export const ROOT = process.cwd();
export const ARTIFACTS_DIR = join(ROOT, "artifacts");
export const SCREENS_DIR = join(ARTIFACTS_DIR, "screens");

/** Design size of the frameless window. */
export const WINDOW = { width: 1280, height: 800 } as const;

/** The renderer logs this once the preload bridge survives a real IPC round-trip (src/renderer/App.tsx). */
export const BRIDGE_LOG = /^\[zylph\] Zylph \S+ · electron \S+ · bridge ok$/;

/** M0 shell landmarks; a missing one means the shell regressed, not just a styling change. */
export const SHELL_SELECTORS = [".win", ".titlebar", ".rail", ".player"] as const;

const PNG_SIGNATURE_HEX = "89504e470d0a1a0a";
const MIN_SCREENSHOT_BYTES = 10_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface ConsoleLine {
  type: string;
  text: string;
}

export interface ZylphApp {
  app: ElectronApplication;
  /** The isolated profile this launch used; pass it back to relaunch with the same state. */
  sandboxHome: string;
  /** First app window (the frameless main window at M0). */
  page: Page;
  /** Everything the renderer logged, in order, from the first window event. */
  consoleLines: ConsoleLine[];
  /** Uncaught renderer exceptions. */
  pageErrors: string[];
  /** Closes Electron and removes the throwaway profile. */
  close(): Promise<void>;
}

function launchEnv(
  sandboxHome: string,
  userDataDir?: string,
  startupScan = false,
): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) inherited[key] = value;
  }
  return {
    ...inherited,
    // src/main/index.ts: append --no-sandbox --disable-gpu --disable-dev-shm-usage before app ready.
    ZYLP_NO_SANDBOX: "1",
    // Forward-looking for src/main/app/paths.ts (§3): tests must never write the real profile.
    ZYLP_USER_DATA_DIR: userDataDir ?? join(sandboxHome, "userdata"),
    // Electron derives userData/cache from these; isolating them also fixes the HiDPI input.
    HOME: sandboxHome,
    XDG_CONFIG_HOME: join(sandboxHome, "config"),
    XDG_CACHE_HOME: join(sandboxHome, "cache"),
    // Startup reconciliation is deterministic-test-hostile (it changes the index ~1.2 s after
    // launch). Specs that are about it opt in; every other spec starts from a still library.
    ZYLP_NO_STARTUP_SCAN: startupScan ? "0" : "1",
  };
}

export interface LaunchOptions {
  sandboxHome?: string;
  userDataDir?: string;
  /**
   * `dismiss` (default) treats the launch like a returning user: if the first-run screen
   * appears it presses "Later", so specs that are not about onboarding start in the shell.
   * `show` leaves it untouched for `welcome.spec.ts`.
   */
  welcome?: "dismiss" | "show";
  /** Let the launch-time reconcile scan run (it is disabled for deterministic tests). */
  startupScan?: boolean;
}

/**
 * Waits for the first-run decision: the welcome screen or the library shell, whichever comes.
 * Returns true when the welcome screen is on screen.
 */
async function welcomeVisible(page: Page): Promise<boolean> {
  await page.waitForFunction(
    () => document.querySelector(".welcome") !== null || document.querySelector(".rail") !== null,
    undefined,
    { timeout: 20_000 },
  );
  return (await page.locator(".welcome").count()) > 0;
}

/**
 * Build (global setup) → launch `out/main/index.js` → wait for the React shell.
 * Console listeners are attached as early as possible: the bridge log fires on first mount.
 */
export async function launchZylph(options: LaunchOptions = {}): Promise<ZylphApp> {
  // A caller-supplied profile survives `close()` so a spec can relaunch and inspect restore.
  const ownsProfile = options.sandboxHome === undefined;
  const sandboxHome = options.sandboxHome ?? mkdtempSync(join(tmpdir(), "zylph-e2e-"));
  const app = await electron.launch({
    args: ["."],
    cwd: ROOT,
    env: launchEnv(sandboxHome, options.userDataDir, options.startupScan === true),
    timeout: 30_000,
  });

  const consoleLines: ConsoleLine[] = [];
  const pageErrors: string[] = [];
  const attached = new WeakSet<Page>();
  const attach = (page: Page): void => {
    if (attached.has(page)) return;
    attached.add(page);
    page.on("console", (message) => consoleLines.push({ type: message.type(), text: message.text() }));
    page.on("pageerror", (error) => pageErrors.push(error.message));
  };
  app.on("window", attach);

  const page = await app.firstWindow({ timeout: 30_000 });
  attach(page);
  await page.waitForSelector(".win", { state: "visible", timeout: 30_000 });

  // Every fresh profile starts on the welcome screen once. Specs that are not about the
  // first-run flow dismiss it exactly like a user would, then continue in the shell.
  if (options.welcome !== "show" && (await welcomeVisible(page))) {
    await page.locator(".welcome-later").click();
    await page.waitForSelector(".rail", { timeout: 20_000 });
  }

  return {
    app,
    page,
    sandboxHome,
    consoleLines,
    pageErrors,
    close: async (): Promise<void> => {
      try {
        await app.close();
      } finally {
        if (ownsProfile) rmSync(sandboxHome, { recursive: true, force: true });
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Console assertions
// ---------------------------------------------------------------------------

export function consoleTranscript(run: ZylphApp): string {
  if (run.consoleLines.length === 0) return "(renderer console was empty)";
  return run.consoleLines.map((line) => `  ${line.type}: ${line.text}`).join("\n");
}

export function findLog(run: ZylphApp, pattern: RegExp): string | undefined {
  return run.consoleLines.map((line) => line.text).find((text) => pattern.test(text));
}

/** Wait for the bridge log; fails with the whole console transcript, which is the useful evidence. */
export async function waitForLog(run: ZylphApp, pattern: RegExp, timeout = 15_000): Promise<string> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = findLog(run, pattern);
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      throw new Error(`renderer console never matched ${pattern} within ${timeout} ms.\nCaptured console:\n${consoleTranscript(run)}`);
    }
    await sleep(50);
  }
}

/** No page errors, no console errors. Call last so late failures are included. */
export function expectHealthy(run: ZylphApp): void {
  expect(run.pageErrors, "uncaught renderer exceptions").toEqual([]);
  const consoleErrors = run.consoleLines.filter((line) => line.type === "error").map((line) => line.text);
  expect(consoleErrors, "renderer console errors").toEqual([]);
}

// ---------------------------------------------------------------------------
// Window / viewport
// ---------------------------------------------------------------------------

export interface WindowFacts {
  count: number;
  bounds: { x: number; y: number; width: number; height: number };
  contentBounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
  title: string;
}

export async function windowFacts(app: ElectronApplication): Promise<WindowFacts> {
  const facts = await app.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const win = windows[0];
    if (!win) return null;
    return {
      count: windows.length,
      bounds: win.getBounds(),
      contentBounds: win.getContentBounds(),
      visible: win.isVisible(),
      title: win.getTitle(),
    };
  });
  if (facts === null) throw new Error("no BrowserWindow exists in the main process");
  return facts;
}

/**
 * The window is created with `show: false` and shown on `ready-to-show` (src/main/index.ts),
 * so "the DOM exists" and "the user sees a window" are two different moments. Boot asserts
 * the second one: poll the main process instead of racing the show.
 *
 * KNOWN APP FLAKE: with `--disable-gpu` under xvfb, Electron
 * occasionally never emits `ready-to-show` for a hidden window (no window manager, software
 * compositing), and the window then stays invisible forever — ~1 in 3 headless launches.
 * The app should not depend on that single event (e.g. fall back to `did-finish-load` or a
 * short timer). Until src/main/index.ts does, the harness forces `show()` after a grace
 * period so the rest of the boot assertions still run, and says so loudly.
 */
const WINDOW_SHOW_GRACE_MS = 3_000;

export interface WindowShown {
  facts: WindowFacts;
  /** True when the app failed to show itself and the harness had to call `win.show()`. */
  forced: boolean;
}

async function pollWindowVisible(run: ZylphApp, timeout: number): Promise<WindowFacts> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const facts = await windowFacts(run.app);
    if (facts.visible) return facts;
    if (Date.now() > deadline) {
      throw new Error(`window never became visible within ${timeout} ms: ${JSON.stringify(facts)}`);
    }
    await sleep(50);
  }
}

export async function waitForWindowShown(run: ZylphApp): Promise<WindowShown> {
  try {
    return { facts: await pollWindowVisible(run, WINDOW_SHOW_GRACE_MS), forced: false };
  } catch {
    // `ready-to-show` was missed (app flake, see above). Force it and keep going.
    console.warn(
      "[zylph-e2e] WARNING: the app did not show its window within " +
        `${WINDOW_SHOW_GRACE_MS} ms (ready-to-show never fired). ` +
        "src/main/index.ts needs a fallback; forcing show() so boot assertions can continue.",
    );
    await run.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.show();
    });
    return { facts: await pollWindowVisible(run, 5_000), forced: true };
  }
}

export interface ViewMetrics {
  width: number;
  height: number;
  dpr: number;
}

export async function viewMetrics(page: Page): Promise<ViewMetrics> {
  return page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio,
  }));
}

/**
 * The Electron equivalent of `page.setViewportSize`: resize the real window's content area.
 * Used by the deterministic screenshots so the frame is pinned to 1280x800 regardless of app defaults.
 */
export async function setWindowContentSize(run: ZylphApp, width: number, height: number): Promise<ViewMetrics> {
  await run.app.evaluate(({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("cannot resize: no BrowserWindow");
    win.setContentSize(size.width, size.height);
  }, { width, height });

  const deadline = Date.now() + 5_000;
  for (;;) {
    const metrics = await viewMetrics(run.page);
    if (metrics.width === width && metrics.height === height) return metrics;
    if (Date.now() > deadline) {
      throw new Error(`window content did not reach ${width}x${height} (last: ${metrics.width}x${metrics.height})`);
    }
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------
// Deterministic screenshots
// ---------------------------------------------------------------------------

const NO_MOTION_CSS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    scroll-behavior: auto !important;
    caret-color: transparent !important;
  }
`;

/**
 * Freeze everything that can make two captures differ: motion, caret, webfont loading and
 * pending paint frames. Playwright's `animations: "disabled"` only covers CSS animations
 * it can rewind, so the reduced-motion media query + style tag are applied on top.
 */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("load");
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" });
  await page.addStyleTag({ content: NO_MOTION_CSS });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
}

export interface Screenshot {
  file: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export async function capture(page: Page, file: string): Promise<Screenshot> {
  mkdirSync(dirname(file), { recursive: true });
  await page.screenshot({ path: file, animations: "disabled", caret: "hide" });
  return inspectScreenshot(file);
}

export function inspectScreenshot(file: string): Screenshot {
  return pngInfo(readFileSync(file), file);
}

/** Validate a PNG buffer (signature, non-empty, sane dimensions) and hash it for comparison. */
export function pngInfo(buffer: Buffer, label = "<buffer>"): Screenshot {
  expect(buffer.subarray(0, 8).toString("hex"), `${label} is not a PNG`).toBe(PNG_SIGNATURE_HEX);
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  expect(buffer.byteLength, `${label} is empty/too small`).toBeGreaterThan(MIN_SCREENSHOT_BYTES);
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  return {
    file: label,
    width,
    height,
    bytes: buffer.byteLength,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

/** A screenshot must be exactly the CSS viewport at the display's pixel ratio (crisp, comparable). */
export function expectScreenshotMatchesViewport(shot: Screenshot, metrics: ViewMetrics): void {
  expect(
    Number.isInteger(metrics.dpr),
    `devicePixelRatio is ${metrics.dpr}: the profile leaked the host's HiDPI settings. ` +
      `Screenshots must render at an integer scale to stay deterministic (see launchZylph).`,
  ).toBe(true);
  expect(shot.width).toBe(Math.round(metrics.width * metrics.dpr));
  expect(shot.height).toBe(Math.round(metrics.height * metrics.dpr));
}
