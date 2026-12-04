import { app, Menu, nativeImage, Tray } from "electron";
import { join } from "node:path";
import type { PlayerWireSnapshot, ShellPlaybackStatus } from "../../shared/ipc";

/**
 * System tray icon + menu.
 *
 * The menu is a *pure function of the last player snapshot* (`buildTrayMenuTemplate`),
 * which is what makes it testable without a tray host: headless Linux (xvfb) has no
 * StatusNotifier/AppIndicator to show anything, but the template is still built from
 * real playback state. Tray construction itself is best-effort and never fatal: a
 * missing icon or a missing tray host logs and leaves the app fully usable.
 *
 * Every item that changes playback sends the same `player.command` path the keyboard
 * and MediaSession use — there is exactly one command path into the engine (§5.8).
 */

export interface TrayMenuActions {
  /** Play when paused/idle, pause when playing (`PlayerCommand` toggle). */
  togglePlayback: () => void;
  next: () => void;
  previous: () => void;
  showMainWindow: () => void;
  quit: () => void;
}

/**
 * Plain menu description (a structural subset of Electron's `MenuItemConstructorOptions`).
 * Deliberately electron-value-free so tests can import and inspect it in plain Node.
 */
export interface TrayMenuItem {
  label?: string;
  type?: "normal" | "separator";
  click?: () => void;
}

/**
 * The tray menu, in the order the design asks for: Play/Pause (label follows state),
 * Next, Previous, separator, Show Zylph, Quit. `status === null` means "no snapshot yet",
 * which reads as Play.
 */
export function buildTrayMenuTemplate(
  status: ShellPlaybackStatus | null,
  actions: TrayMenuActions,
): TrayMenuItem[] {
  const playing = status === "playing";
  return [
    { label: playing ? "Pause" : "Play", click: actions.togglePlayback },
    { label: "Next", click: actions.next },
    { label: "Previous", click: actions.previous },
    { type: "separator" },
    { label: "Show Zylph", click: actions.showMainWindow },
    { label: "Quit", click: actions.quit },
  ];
}

export interface TrayController {
  /** False when creation failed or the icon is missing; `update`/`destroy` stay safe. */
  readonly available: boolean;
  /** Rebuilds the menu only when the label-relevant state (status / title) changes. */
  update(snapshot: PlayerWireSnapshot | null): void;
  destroy(): void;
}

export interface CreateTrayOptions {
  actions: TrayMenuActions;
  /** Current relayed snapshot, used for the initial label before the first publish. */
  getSnapshot: () => PlayerWireSnapshot | null;
  /** Defaults to `<appPath>/resources/tray-icon.png` (dev: repo root, prod: app.asar). */
  iconPath?: string;
}

const TRAY_ICON_SIZE = 22;

function loadTrayIcon(filePath: string): Electron.NativeImage | null {
  try {
    const image = nativeImage.createFromPath(filePath);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    return width === TRAY_ICON_SIZE && height === TRAY_ICON_SIZE
      ? image
      : image.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE, quality: "best" });
  } catch {
    return null;
  }
}

/**
 * Creates the tray. Under xvfb (or any session without a status-notifier host) `new Tray`
 * can still succeed but render nowhere, so it must not block startup; if it throws we
 * swallow it and return an inert controller.
 */
export function createTray(options: CreateTrayOptions): TrayController {
  let tray: Tray | null = null;
  let lastStatus: ShellPlaybackStatus | null = null;
  let lastTitle: string | null = null;

  const template = (status: ShellPlaybackStatus | null): Electron.MenuItemConstructorOptions[] =>
    buildTrayMenuTemplate(status, options.actions);

  try {
    const iconPath = options.iconPath ?? join(app.getAppPath(), "resources", "tray-icon.png");
    const icon = loadTrayIcon(iconPath);
    if (icon === null) {
      console.warn(`[zylph] tray icon missing at ${iconPath}; tray disabled`);
    } else {
      tray = new Tray(icon);
      const snapshot = options.getSnapshot();
      lastStatus = snapshot?.status ?? null;
      lastTitle = snapshot?.title ?? null;
      tray.setToolTip(lastTitle === null ? "Zylph" : `Zylph — ${lastTitle}`);
      tray.setContextMenu(Menu.buildFromTemplate(template(lastStatus)));
      // Linux tray hosts deliver a primary click; it always opens the main window.
      tray.on("click", () => {
        options.actions.showMainWindow();
      });
      console.info("[zylph] tray created (a headless session may not display it)");
    }
  } catch (error) {
    tray = null;
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[zylph] tray unavailable in this environment: ${reason}`);
  }

  const update = (snapshot: PlayerWireSnapshot | null): void => {
    if (tray === null) return;
    const status = snapshot?.status ?? null;
    const title = snapshot?.title ?? null;
    if (status === lastStatus && title === lastTitle) return;
    lastStatus = status;
    lastTitle = title;
    try {
      tray.setContextMenu(Menu.buildFromTemplate(template(status)));
      tray.setToolTip(title === null ? "Zylph" : `Zylph — ${title}`);
    } catch (error) {
      console.warn(
        `[zylph] tray menu update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const destroy = (): void => {
    if (tray === null) return;
    tray.destroy();
    tray = null;
  };

  return {
    get available(): boolean {
      return tray !== null;
    },
    update,
    destroy,
  };
}
