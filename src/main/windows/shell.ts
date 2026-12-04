/**
 * Main-window relay for the desktop shell.
 *
 * The tray follows playback, and the main window publishes a coalesced snapshot at most a few
 * times a second. This is the only shell IPC the desktop shell needs.
 */
import { ipcMain, type BrowserWindow, type WebContents } from "electron";
import { CHANNELS, isPlayerWireSnapshot, type PlayerWireSnapshot, type WireResult } from "../../shared/ipc";

export interface ShellIpcOptions {
  getMainWindow: () => BrowserWindow | null;
  /** Every accepted snapshot; the tray label follows it. */
  onSnapshot?: (snapshot: PlayerWireSnapshot) => void;
}

const SHELL_INVOKE_CHANNELS = [CHANNELS.playerPublish] as const;

/** Registers the shell relay. Returns a cleanup function (main calls it on `will-quit`). */
export function registerShellIpc(options: ShellIpcOptions): () => void {
  const isTrustedSender = (sender: WebContents): boolean => {
    const main = options.getMainWindow();
    return main !== null && !main.isDestroyed() && main.webContents.id === sender.id;
  };

  ipcMain.handle(CHANNELS.playerPublish, (event, payload: unknown): WireResult<void> => {
    if (!isTrustedSender(event.sender)) return { ok: false, error: "UNKNOWN_SENDER" };
    if (!isPlayerWireSnapshot(payload)) return { ok: false, error: "INVALID_SNAPSHOT" };
    options.onSnapshot?.(payload);
    return { ok: true, value: undefined };
  });

  return () => {
    for (const channel of SHELL_INVOKE_CHANNELS) ipcMain.removeHandler(channel);
  };
}
