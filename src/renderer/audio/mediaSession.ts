/**
 * OS media integration + the shell relay for the one playback engine.
 *
 * `navigator.mediaSession` is Chromium's MPRIS bridge on Linux: metadata, playbackState
 * and action handlers here are what hardware media keys and desktop media widgets drive.
 * The main window is the only renderer that owns audio, so it also publishes a coalesced
 * snapshot (~4/s) for the tray, and listens for the commands the tray sends back.
 *
 * Attached once for the main window from `src/renderer/main.tsx`. Idempotent and returns
 * a detach function, so App-level wiring / HMR / StrictMode cannot double-attach.
 */
import { artMediaUrl } from "../../shared/media";
import {
  isShellPlayerCommand,
  type PlayerWireSnapshot,
  type ShellPlayerCommand,
} from "../../shared/ipc";
import { usePlayerStore } from "../stores/playerStore";
import type { PlayerSnapshot } from "./types";

/** Snapshot pushes are not per-frame data: at most four per second. */
const PUBLISH_INTERVAL_MS = 250;
/** Position state is refreshed every 5 s while playing, and on every transition (§5.8). */
const POSITION_STATE_INTERVAL_MS = 5_000;
const DEFAULT_SEEK_STEP_S = 10;

const MEDIA_SESSION_ACTIONS: readonly MediaSessionAction[] = [
  "play",
  "pause",
  "stop",
  "nexttrack",
  "previoustrack",
  "seekto",
  "seekforward",
  "seekbackward",
];

/** The currently attached bridge, so a second `attachMediaSession()` cleans up the first. */
let detachCurrent: (() => void) | null = null;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The main window publishes this shape; `publishedAt` is stamped at publish time. */
/**
 * MediaSession artwork must be something the platform's media service can actually load.
 * `zylph-media://` is a renderer-only scheme, so the artwork is upgraded to a data URL once
 * the cover has been read from the cache. The custom URL is set first so artwork appears
 * immediately where it is supported.
 */
const artworkCache = new Map<number, string>();
const ARTWORK_CACHE_LIMIT = 64;

async function artworkDataUrl(artId: number): Promise<string | null> {
  const cached = artworkCache.get(artId);
  if (cached !== undefined) return cached;
  try {
    const response = await fetch(artMediaUrl(artId), { cache: "force-cache" });
    if (!response.ok) return null;
    const blob = await response.blob();
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("artwork reader returned a non-string"));
      };
      reader.onerror = () => reject(reader.error ?? new Error("artwork read failed"));
      reader.readAsDataURL(blob);
    });
    if (artworkCache.size >= ARTWORK_CACHE_LIMIT) {
      const oldest = artworkCache.keys().next().value;
      if (oldest !== undefined) artworkCache.delete(oldest);
    }
    artworkCache.set(artId, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

function toWireSnapshot(snapshot: PlayerSnapshot): PlayerWireSnapshot {
  return {
    status: snapshot.status,
    trackId: snapshot.trackId,
    title: snapshot.title,
    artistName: snapshot.artistName,
    albumTitle: snapshot.albumTitle,
    artId: snapshot.artId,
    durationMs: snapshot.durationMs,
    positionMs: snapshot.positionMs,
    volume: snapshot.volume,
    muted: snapshot.muted,
    shuffle: snapshot.shuffle,
    repeat: snapshot.repeat,
    publishedAt: Date.now(),
  };
}

function readSnapshot(): PlayerSnapshot {
  const state = usePlayerStore.getState();
  return {
    status: state.status,
    trackId: state.trackId,
    title: state.title,
    artistName: state.artistName,
    albumTitle: state.albumTitle,
    artId: state.artId,
    durationMs: state.durationMs,
    positionMs: state.positionMs,
    volume: state.volume,
    muted: state.muted,
    shuffle: state.shuffle,
    repeat: state.repeat,
    eqEnabled: state.eqEnabled,
    crossfadeMs: state.crossfadeMs,
    replayGain: state.replayGain,
    error: state.error,
  };
}

/**
 * A tray command mapped onto the same store actions the keyboard uses.
 * The engine's own `applyCommand` is reachable only through the store, so there is one
 * command path into playback.
 */
export function applyShellCommand(command: ShellPlayerCommand): void {
  const player = usePlayerStore.getState();
  switch (command.type) {
    case "play":
      void player.play();
      break;
    case "pause":
      player.pause();
      break;
    case "toggle":
      void player.toggle();
      break;
    case "next":
      void player.next();
      break;
    case "previous":
      void player.previous();
      break;
    case "seek":
      player.seek(Math.max(0, command.positionMs));
      break;
    case "seekBy":
      player.seekBy(command.deltaMs);
      break;
    case "setVolume":
      player.setVolume(clamp(command.volume, 0, 1));
      break;
    case "setMuted":
      player.setMuted(command.muted);
      break;
  }
}

function applyPositionState(session: MediaSession, snapshot: PlayerSnapshot): void {
  const duration = snapshot.durationMs / 1000;
  if (!(duration > 0)) {
    session.setPositionState();
    return;
  }
  const position = clamp(snapshot.positionMs / 1000, 0, duration);
  session.setPositionState({ duration, playbackRate: 1, position });
}

function installActionHandlers(session: MediaSession): void {
  const set = (
    action: MediaSessionAction,
    handler: ((details: MediaSessionActionDetails) => void) | null,
  ): void => {
    try {
      session.setActionHandler(action, handler);
    } catch {
      // Some actions are unsupported by the platform's media integration; that is fine.
    }
  };

  set("play", () => {
    void usePlayerStore.getState().play();
  });
  set("pause", () => {
    usePlayerStore.getState().pause();
  });
  set("stop", () => {
    const player = usePlayerStore.getState();
    player.pause();
    player.seek(0);
  });
  set("nexttrack", () => {
    void usePlayerStore.getState().next();
  });
  set("previoustrack", () => {
    void usePlayerStore.getState().previous();
  });
  set("seekto", (details) => {
    if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime)) {
      usePlayerStore.getState().seek(Math.max(0, details.seekTime * 1000));
    }
  });
  set("seekforward", (details) => {
    const step = details.seekOffset ?? DEFAULT_SEEK_STEP_S;
    usePlayerStore.getState().seekBy(step * 1000);
  });
  set("seekbackward", (details) => {
    const step = details.seekOffset ?? DEFAULT_SEEK_STEP_S;
    usePlayerStore.getState().seekBy(-step * 1000);
  });
}

/**
 * Attaches MediaSession, snapshot publishing and the tray command listener to the
 * player store. Returns a detach function; calling it twice is safe.
 */
export function attachMediaSession(): () => void {
  detachCurrent?.();

  const bridge = window.zylph;
  const session = typeof navigator !== "undefined" ? (navigator.mediaSession ?? null) : null;

  let previous: PlayerSnapshot | null = null;
  let lastPositionStateAt = 0;
  let pending: PlayerSnapshot | null = null;
  let publishTimer: number | null = null;
  let lastPublishAt = 0;
  let lastPublished: PlayerSnapshot | null = null;

  const flushPublish = (): void => {
    if (publishTimer !== null) {
      window.clearTimeout(publishTimer);
      publishTimer = null;
    }
    if (pending === null) return;
    const snapshot = pending;
    pending = null;
    lastPublishAt = performance.now();
    lastPublished = snapshot;
    // Fire-and-forget: main feeds the tray label. A rejection only means the
    // app is quitting and the handler is already gone.
    bridge?.player.publish(toWireSnapshot(snapshot)).catch(() => {});
  };

  const schedulePublish = (snapshot: PlayerSnapshot): void => {
    pending = snapshot;
    const transition =
      lastPublished === null ||
      lastPublished.trackId !== snapshot.trackId ||
      lastPublished.status !== snapshot.status;
    const elapsed = performance.now() - lastPublishAt;
    if (transition || elapsed >= PUBLISH_INTERVAL_MS) {
      flushPublish();
      return;
    }
    if (publishTimer === null) {
      publishTimer = window.setTimeout(flushPublish, PUBLISH_INTERVAL_MS - elapsed);
    }
  };

  const syncSession = (before: PlayerSnapshot | null, next: PlayerSnapshot): void => {
    if (session === null) return;
    const trackChanged = before === null || before.trackId !== next.trackId;
    const statusChanged = before === null || before.status !== next.status;
    try {
      if (trackChanged) {
        session.metadata =
          typeof MediaMetadata === "function"
            ? new MediaMetadata({
                title: next.title ?? "Zylph",
                artist: next.artistName ?? "",
                album: next.albumTitle ?? "",
                artwork:
                  next.artId !== null
                    ? [{ src: artMediaUrl(next.artId), sizes: "512x512", type: "image/jpeg" }]
                    : [],
              })
            : null;
      }
      if (trackChanged && typeof MediaMetadata === "function" && next.artId !== null) {
        const artId = next.artId;
        const metadata = session.metadata;
        if (metadata !== null) {
          void artworkDataUrl(artId).then((dataUrl) => {
            if (dataUrl === null || session.metadata !== metadata) return;
            try {
              session.metadata = new MediaMetadata({
                title: metadata.title,
                artist: metadata.artist,
                album: metadata.album,
                artwork: [{ src: dataUrl, sizes: "512x512", type: "image/jpeg" }],
              });
            } catch {
              // Keep the custom-scheme artwork when the platform rejects the data URL.
            }
          });
        }
      }
      if (trackChanged || statusChanged) {
        session.playbackState =
          next.status === "playing"
            ? "playing"
            : next.status === "paused" || next.status === "ended"
              ? "paused"
              : "none";
      }
      const now = performance.now();
      if (trackChanged || statusChanged || now - lastPositionStateAt >= POSITION_STATE_INTERVAL_MS) {
        lastPositionStateAt = now;
        applyPositionState(session, next);
      }
    } catch {
      // MediaSession is best-effort: never let a platform limitation break playback.
    }
  };

  if (session !== null) installActionHandlers(session);

  const unsubscribe = usePlayerStore.subscribe((state) => {
    const snapshot: PlayerSnapshot = state;
    syncSession(previous, snapshot);
    previous = snapshot;
    schedulePublish(snapshot);
  });

  const offCommand =
    bridge === undefined
      ? undefined
      : bridge.player.onCommand((command) => {
          if (isShellPlayerCommand(command)) applyShellCommand(command);
        });

  // Seed both consumers immediately: the tray can label Play/Pause before the first track.
  const initial = readSnapshot();
  syncSession(null, initial);
  previous = initial;
  schedulePublish(initial);

  const detach = (): void => {
    unsubscribe();
    offCommand?.();
    if (publishTimer !== null) {
      window.clearTimeout(publishTimer);
      publishTimer = null;
    }
    if (session !== null) {
      for (const action of MEDIA_SESSION_ACTIONS) {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Ignore: unsupported action, or the session is already gone (window teardown).
        }
      }
    }
    if (detachCurrent === detach) detachCurrent = null;
  };
  detachCurrent = detach;
  return detach;
}
