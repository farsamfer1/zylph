import { app, BrowserWindow, ipcMain, shell } from "electron";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHANNELS,
  type AppInfo,
  type PlayerWireSnapshot,
  type ShellPlayerCommand,
  type WireResult,
} from "../shared/ipc";
import { migrateLegacyProfile } from "./app/profileMigration";
import { resolveAppPaths } from "./app/paths";
import { openWithRecovery, type RecoveryNotice } from "./app/recovery";
import {
  flushWindowState,
  loadWindowState,
  trackMainWindowBounds,
  usableWindowBounds,
} from "./app/windowState";
import { createLibraryMediaResolver } from "./app/mediaResolver";
import { createDevMediaResolver } from "./protocol/devResolver";
import { registerLibraryIpc } from "./ipc/library";
import { registerHistoryIpc } from "./ipc/history";
import { registerPlaylistIpc } from "./ipc/playlists";
import { createLibraryService, type LibraryService } from "./library/service";
import { createScanWorker } from "./library/nodeWorkerHost";
import { createFolderWatcher, type FolderWatcher } from "./library/watcher";
import { registerMediaProtocol, registerMediaScheme } from "./protocol/mediaProtocol";
import { registerShellIpc } from "./windows/shell";
import { createTray, type TrayController } from "./windows/tray";

/**
 * Main process entry: lifecycle, one window, window controls and app info.
 * Library, protocol handler and player wiring live in their own modules.
 */

const isDev = !app.isPackaged;

// Container and CI environments have no setuid helper for Chromium's sandbox.
// Opt in explicitly rather than disabling it for real users.
if (process.env.ZYLP_NO_SANDBOX === "1") {
  app.commandLine.appendSwitch("no-sandbox");
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("disable-dev-shm-usage");
}

app.setName("Zylph");

// The app used to be called "Timbre", so an existing profile lives under <appData>/Timbre.
// Move it before Chromium or the database touches the profile (see profileMigration.ts).
// Tests and portable runs point ZYLP_USER_DATA_DIR somewhere isolated and skip this.
if (!process.env.ZYLP_USER_DATA_DIR) {
  try {
    const migration = migrateLegacyProfile({ appDataDir: app.getPath("appData") });
    if (migration.migrated) {
      console.info(`[zylph] migrated the pre-rename profile to ${migration.to}`);
    }
  } catch (error) {
    console.warn(
      `[zylph] profile migration skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// zylph-media:// is a privileged standard scheme: it has to be declared before Chromium
// initialises, i.e. before `ready`.
registerMediaScheme();

let mainWindow: BrowserWindow | null = null;
let libraryService: LibraryService | null = null;
let stopLibraryIpc: (() => void) | null = null;
let stopPlaylistIpc: (() => void) | null = null;
let stopHistoryIpc: (() => void) | null = null;
let recoveryNotice: RecoveryNotice | null = null;
// Desktop shell: the tray relays commands; the playback engine stays in the main window.
let stopShellIpc: (() => void) | null = null;
let trayController: TrayController | null = null;
// Folder watching: filesystem events trigger a debounced incremental scan.
let folderWatcher: FolderWatcher | null = null;
let stopWatchProgress: (() => void) | null = null;
let watchScanQueued = false;

function ok<T>(value: T): WireResult<T> {
  return { ok: true, value };
}

/**
 * The single path from the tray into the engine: main forwards the command
 * to the main window renderer, which applies it to the only playback store (§5.8, §7.5).
 */
let traySnapshot: PlayerWireSnapshot | null = null;

function sendPlayerCommand(command: ShellPlayerCommand): void {
  if (mainWindow !== null && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(CHANNELS.playerCommand, command);
  }
}

/** Tray "Show Zylph": focus the existing main window or recreate it. */
function showMainWindow(): void {
  const win = mainWindow;
  if (win !== null && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return;
  }
  mainWindow = createMainWindow();
}

function createMainWindow(): BrowserWindow {
  // Come back at the size and place the user left it, when that geometry still fits a display.
  const savedBounds = usableWindowBounds(loadWindowState().main);
  const win = new BrowserWindow({
    ...(savedBounds ?? { width: 1280, height: 800 }),
    minWidth: 960,
    minHeight: 600,
    show: false,
    frame: false,
    backgroundColor: "#0B0B0D",
    title: "Zylph",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  trackMainWindowBounds(win);

  // Never navigate the app window away from the app; open real links externally.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  // Same rule for in-place navigation: the window only ever shows the app itself.
  win.webContents.on("will-navigate", (event) => {
    event.preventDefault();
  });

  // Show on the first available signal: `ready-to-show` can be missed under bare X servers
  // (headless CI/xvfb), so `did-finish-load` and a last-resort timer back it up.
  let shown = false;
  const showWindow = (): void => {
    if (shown || win.isDestroyed()) return;
    shown = true;
    win.show();
    win.focus();
  };
  win.once("ready-to-show", showWindow);
  win.webContents.once("did-finish-load", showWindow);
  const showTimer = setTimeout(showWindow, 2500);
  win.once("closed", () => clearTimeout(showTimer));

  // Agents verify the app headlessly: forward renderer logs to stdout.
  win.webContents.on("console-message" as never, (...args: unknown[]) => {
    const detail = args.find((a) => a && typeof a === "object" && "message" in (a as object));
    const message =
      detail !== undefined
        ? String((detail as { message: unknown }).message)
        : typeof args[2] === "string"
          ? args[2]
          : "";
    if (message) console.log(`[renderer] ${message}`);
  });

  // Headless verification hook: write a PNG and exit (used by CI, never by users).
  const shotPath = process.env.ZYLP_SCREENSHOT;
  if (shotPath) {
    win.once("ready-to-show", () => {
      win.show();
      setTimeout(() => {
        void win.webContents
          .capturePage()
          .then((image) => {
            writeFileSync(shotPath, image.toPNG());
            console.log(`[zylph] screenshot ${shotPath}`);
          })
          .catch((error: unknown) => console.error("[zylph] screenshot failed", error))
          .finally(() => app.exit(0));
      }, 900);
    });
  }

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

ipcMain.handle(CHANNELS.appInfo, (): WireResult<AppInfo> => {
  let paths: AppInfo["paths"] = null;
  try {
    const resolved = resolveAppPaths();
    paths = {
      userDataDir: resolved.userDataDir,
      databaseFile: resolved.databaseFile,
      artCacheDir: resolved.artCacheDir,
    };
  } catch {
    // Settings simply omits the location rows when it cannot be resolved.
  }
  return ok({
    recovery: recoveryNotice === null ? null : { quarantinedPath: recoveryNotice.quarantinedPath, reason: recoveryNotice.reason },
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron ?? "unknown",
    chrome: process.versions.chrome ?? "unknown",
    node: process.versions.node,
    platform: process.platform,
    isDev,
    paths,
  });
});

ipcMain.on(CHANNELS.windowSetBackground, (event, color: unknown) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  // Only a plain hex colour is accepted; the renderer sends the resolved --app token.
  if (window === null || window.isDestroyed()) return;
  if (typeof color === "string" && /^#[0-9a-fA-F]{6}$/.test(color)) {
    window.setBackgroundColor(color);
  }
});

ipcMain.on(CHANNELS.windowMinimize, (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize();
});

ipcMain.on(CHANNELS.windowToggleMaximize, (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

ipcMain.on(CHANNELS.windowClose, (event) => {
  BrowserWindow.fromWebContents(event.sender)?.close();
});

app.whenReady().then(() => {
  // Library index first: the window reads its counts and rows as soon as it paints.
  const paths = resolveAppPaths();
  // A corrupt index is derived data: move it aside and rebuild rather than refuse to launch.
  const opened = openWithRecovery(paths, () =>
    createLibraryService({
      userDataDir: paths.userDataDir,
      workerFactory: createScanWorker,
    }),
  );
  recoveryNotice = opened.recovery;
  const service = opened.service;
  libraryService = service;

  // One watcher across all roots. A change during a running scan asks for one follow-up scan
  // after it finishes instead of stacking scan requests.
  const requestWatchScan = async (): Promise<void> => {
    if (service.scanner.getStatus().state !== "idle") {
      watchScanQueued = true;
      return;
    }
    // Full, not incremental: a watched change can also be a *removal*, and only a full scan
    // runs the prune stage that marks vanished files missing (playlists keep their rows).
    await service.scanner.start({ full: true });
  };
  folderWatcher = createFolderWatcher({
    roots: async () => service.listRoots().map((root) => ({ id: root.id, path: root.path })),
    ignorePaths: [paths.userDataDir, paths.artCacheDir],
    requestScan: () => requestWatchScan(),
    log: (line) => console.info(`[zylph] ${line}`),
  });
  void folderWatcher.start();
  stopWatchProgress = service.scanner.onProgress((progress) => {
    if ((progress.stage === "done" || progress.stage === "cancelled") && watchScanQueued) {
      watchScanQueued = false;
      void service.scanner.start({ full: true });
    }
  });

  stopLibraryIpc = registerLibraryIpc({
    service,
    getMainWindow: () => mainWindow,
    getWatchStatus: () => {
      const folders = folderWatcher?.folders() ?? 0;
      // With no roots there is nothing to fail at, so the line reads as watching rather than
      // as an unsupported platform.
      return { active: folders > 0 || service.listRoots().length === 0, folders };
    },
    onRootsChanged: () => {
      void folderWatcher?.restart();
    },
  });
  stopPlaylistIpc = registerPlaylistIpc({
    db: service.db,
    getMainWindow: () => mainWindow,
  });
  stopHistoryIpc = registerHistoryIpc({ db: service.db });

  // zylph-media:// resolves through the index: track rows to audio files, art rows to cached
  // cover files. ZYLP_MEDIA_ROOT keeps the old path-based dev resolver available for specs
  // that predate the index; the packaged app never sets it.
  const devMediaRoot = process.env.ZYLP_MEDIA_ROOT;
  registerMediaProtocol(
    devMediaRoot !== undefined && devMediaRoot !== ""
      ? createDevMediaResolver(devMediaRoot)
      : createLibraryMediaResolver(service),
  );

  mainWindow = createMainWindow();

  // Desktop shell: the tray relays commands to the one playback engine.
  trayController = createTray({
    actions: {
      togglePlayback: () => sendPlayerCommand({ type: "toggle" }),
      next: () => sendPlayerCommand({ type: "next" }),
      previous: () => sendPlayerCommand({ type: "previous" }),
      showMainWindow,
      quit: () => app.quit(),
    },
    getSnapshot: () => traySnapshot,
  });
  stopShellIpc = registerShellIpc({
    getMainWindow: () => mainWindow,
    onSnapshot: (snapshot) => {
      traySnapshot = snapshot;
      trayController?.update(snapshot);
    },
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createMainWindow();
  });
});

app.on("will-quit", () => {
  flushWindowState();
  stopShellIpc?.();
  stopShellIpc = null;
  trayController?.destroy();
  trayController = null;
  folderWatcher?.stop();
  folderWatcher = null;
  stopWatchProgress?.();
  stopWatchProgress = null;
  stopLibraryIpc?.();
  stopLibraryIpc = null;
  stopPlaylistIpc?.();
  stopPlaylistIpc = null;
  stopHistoryIpc?.();
  stopHistoryIpc = null;
  libraryService?.close();
  libraryService = null;
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
