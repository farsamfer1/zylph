import { app, screen, type BrowserWindow, type Rectangle } from "electron";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveAppPaths } from "./paths";

/**
 * Window geometry persistence: the main window comes back at
 * the size and place the user left it.
 *
 * Everything is validated on read: a stale position from an unplugged monitor, a corrupted
 * file, or a window larger than the current display must never produce an invisible window.
 * Writes are debounced and atomic (temp file + rename) so a crash cannot truncate the file.
 */

export interface WindowState {
  main: Rectangle | null;
}

const EMPTY: WindowState = { main: null };
const SAVE_DEBOUNCE_MS = 400;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function statePath(): string {
  return join(resolveAppPaths().userDataDir, "window-state.json");
}

function parseState(raw: string): WindowState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...EMPTY };
  }
  if (typeof parsed !== "object" || parsed === null) return { ...EMPTY };
  const record = parsed as Record<string, unknown>;
  const mainRaw = record.main as Record<string, unknown> | null | undefined;

  const main =
    mainRaw !== null &&
    mainRaw !== undefined &&
    isFiniteNumber(mainRaw.x) &&
    isFiniteNumber(mainRaw.y) &&
    isFiniteNumber(mainRaw.width) &&
    isFiniteNumber(mainRaw.height) &&
    mainRaw.width >= MIN_WIDTH &&
    mainRaw.height >= MIN_HEIGHT
      ? { x: mainRaw.x, y: mainRaw.y, width: mainRaw.width, height: mainRaw.height }
      : null;

  return { main };
}

export function loadWindowState(): WindowState {
  try {
    const file = statePath();
    if (!existsSync(file)) return { ...EMPTY };
    return parseState(readFileSync(file, "utf8"));
  } catch {
    return { ...EMPTY };
  }
}

let pending: WindowState | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function writeNow(state: WindowState): void {
  try {
    const file = statePath();
    mkdirSync(dirname(file), { recursive: true });
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(temp, file);
  } catch {
    // Geometry is a convenience; failing to persist it must never break the app.
  }
}

/** Coalesces move/resize storms into one write. */
export function saveWindowState(patch: Partial<WindowState>): void {
  pending = { ...(pending ?? loadWindowState()), ...patch };
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const state = pending;
    pending = null;
    if (state) writeNow(state);
  }, SAVE_DEBOUNCE_MS);
}

/** Flushes synchronously on quit, where a timer would never fire. */
export function flushWindowState(): void {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (pending) {
    writeNow(pending);
    pending = null;
  }
}

const intersects = (a: Rectangle, b: Rectangle): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/**
 * Saved geometry, or null when it is unusable: a window that no longer touches any display,
 * or one bigger than the work area it would land on.
 */
export function usableWindowBounds(saved: Rectangle | null): Rectangle | null {
  if (saved === null) return null;
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  if (!displays.some((area) => intersects(saved, area))) return null;
  const target = screen.getDisplayMatching(saved).workArea;
  const width = Math.min(saved.width, target.width);
  const height = Math.min(saved.height, target.height);
  if (width < MIN_WIDTH || height < MIN_HEIGHT) return null;
  const x = Math.min(Math.max(saved.x, target.x), target.x + target.width - width);
  const y = Math.min(Math.max(saved.y, target.y), target.y + target.height - height);
  return { x, y, width, height };
}

/** Records the main window's geometry whenever the user moves or resizes it. */
export function trackMainWindowBounds(win: BrowserWindow): void {
  const record = (): void => {
    if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
    saveWindowState({ main: win.getBounds() });
  };
  win.on("resize", record);
  win.on("move", record);
  win.on("maximize", () => saveWindowState({ main: win.getNormalBounds() }));
  win.on("close", () => {
    if (!win.isDestroyed()) saveWindowState({ main: win.isMaximized() ? win.getNormalBounds() : win.getBounds() });
    flushWindowState();
  });
  void app.whenReady();
}
