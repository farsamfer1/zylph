import { create } from "zustand";
import type { PlaybackStatus } from "../audio/types";

/**
 * Sleep timer (app menu). A local-only convenience every desktop player has: stop after a
 * countdown, at the end of the current track, or at the end of the current album. When it
 * fires it pauses whatever is playing and forgets itself. Kept in its own store so neither
 * the countdown nor the player watch makes playback snapshots churn.
 */

export type SleepMode = "off" | "minutes" | "track" | "album";

export const SLEEP_OPTIONS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 15, label: "15 minutes" },
  { minutes: 30, label: "30 minutes" },
  { minutes: 45, label: "45 minutes" },
  { minutes: 60, label: "1 hour" },
];

/**
 * How close to the end counts as "the end". Engine snapshots arrive every 250 ms (jitter can
 * make that ~300 ms), the smoothed position is interpolated between them, and the masked
 * seam starts 180 ms early. A 500 ms window plus the 100 ms watch below guarantees the pause
 * lands before the engine hands the queue to the next track, including under load.
 */
export const SLEEP_TRACK_END_THRESHOLD_MS = 500;
/** Cadence of the direct store read while a watch is armed (snapshot events alone can drift). */
const SLEEP_WATCH_INTERVAL_MS = 100;

/**
 * The slice of `PlayerSnapshot` the sleep decisions need. Structural on purpose: the pure
 * helpers below stay testable without the engine, React or zustand.
 */
export interface PlaybackSnapshotLike {
  status: PlaybackStatus;
  trackId: number | null;
  albumTitle: string | null;
  durationMs: number;
  positionMs: number;
}

/** Album the timer is anchored to; `null` until the first playing snapshot is seen. */
export interface SleepAlbumAnchor {
  trackId: number | null;
  albumTitle: string | null;
}

/** End of the current track: playing, and one tick away from the engine's advance seam. */
export function shouldStopForTrack(snapshot: PlaybackSnapshotLike): boolean {
  if (snapshot.status !== "playing" || snapshot.durationMs <= 0) return false;
  return snapshot.durationMs - snapshot.positionMs <= SLEEP_TRACK_END_THRESHOLD_MS;
}

/**
 * End of the current album: a *playing* snapshot now belongs to another album than the
 * anchored one. Moving to the next track of the same album (or an unknown album) keeps the
 * timer armed; nothing is stopped while paused/loading/idle.
 */
export function shouldStopForAlbum(
  snapshot: PlaybackSnapshotLike,
  anchor: SleepAlbumAnchor | null,
): boolean {
  if (snapshot.status !== "playing") return false;
  if (anchor === null || anchor.albumTitle === null) return false;
  if (snapshot.albumTitle === null) return false;
  return snapshot.albumTitle !== anchor.albumTitle;
}

/** The anchor album mode remembers: nothing when playback is stopped or has no track. */
export function albumAnchorFor(snapshot: PlaybackSnapshotLike): SleepAlbumAnchor | null {
  if (isSleepPlaybackStopped(snapshot) || snapshot.trackId === null) return null;
  return { trackId: snapshot.trackId, albumTitle: snapshot.albumTitle };
}

/** Playback finished on its own (queue end / explicit stop): the timer quietly disarms. */
export function isSleepPlaybackStopped(snapshot: Pick<PlaybackSnapshotLike, "status">): boolean {
  return snapshot.status === "idle" || snapshot.status === "ended";
}

interface SleepState {
  mode: SleepMode;
  /** Countdown target (epoch ms) while `mode === "minutes"`; null otherwise. */
  endsAt: number | null;
  /** Selected countdown option while `mode === "minutes"`; null otherwise. */
  minutes: number | null;
  /** `null` cancels; any option starts (or replaces) the minute countdown. */
  setSleepTimer(minutes: number | null): void;
  /** "off" cancels everything; "track"/"album" watch the player instead of a clock. */
  setSleepMode(mode: "off" | "track" | "album"): void;
}

type PlayerStoreModule = typeof import("./playerStore");
type PlayerStore = PlayerStoreModule["usePlayerStore"];
type WatchMode = "track" | "album";

let handle: ReturnType<typeof setTimeout> | null = null;
let playerStorePromise: Promise<PlayerStoreModule> | null = null;
let unsubscribePlayer: (() => void) | null = null;
let watchTimer: ReturnType<typeof setInterval> | null = null;
/** Bumped on every (dis)arm so a watch whose lazy import resolves late stays inert. */
let watchToken = 0;
let albumAnchor: SleepAlbumAnchor | null = null;
let fired = false;

function loadPlayerStore(): Promise<PlayerStoreModule> {
  playerStorePromise ??= import("./playerStore");
  return playerStorePromise;
}

function pauseIfPlaying(usePlayerStore: PlayerStore): void {
  const player = usePlayerStore.getState();
  if (player.status === "playing" || player.status === "loading") player.pause();
}

function clearCountdown(): void {
  if (handle !== null) {
    clearTimeout(handle);
    handle = null;
  }
}

function stopPlayerWatch(): void {
  watchToken += 1;
  if (unsubscribePlayer !== null) {
    unsubscribePlayer();
    unsubscribePlayer = null;
  }
  if (watchTimer !== null) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  albumAnchor = null;
  fired = false;
}

/** Disarms first: `pause()` publishes a snapshot synchronously and would re-enter the watch. */
function finishPlaybackWatch(usePlayerStore: PlayerStore): void {
  if (fired) return;
  fired = true;
  useSleepStore.setState({ mode: "off", endsAt: null, minutes: null });
  stopPlayerWatch();
  pauseIfPlaying(usePlayerStore);
}

function onPlayerSnapshot(
  mode: WatchMode,
  snapshot: PlaybackSnapshotLike,
  usePlayerStore: PlayerStore,
): void {
  if (fired) return;
  if (mode === "track") {
    if (shouldStopForTrack(snapshot)) finishPlaybackWatch(usePlayerStore);
    return;
  }
  // Album mode: anchor null means "armed before anything played" — wait for playback.
  if (albumAnchor === null) {
    if (snapshot.status === "playing") albumAnchor = albumAnchorFor(snapshot);
    return;
  }
  // Playback finished on its own (queue end / stop): the timer quietly disarms.
  if (isSleepPlaybackStopped(snapshot)) {
    useSleepStore.setState({ mode: "off", endsAt: null, minutes: null });
    stopPlayerWatch();
    return;
  }
  if (shouldStopForAlbum(snapshot, albumAnchor)) finishPlaybackWatch(usePlayerStore);
}

/**
 * One subscription for both watch modes, armed lazily and torn down here or on any mode
 * change. The anchor is taken from the state playback is in when album mode is chosen; if
 * nothing is playing yet, the first playing snapshot supplies it.
 */
function armPlayerWatch(mode: WatchMode): void {
  stopPlayerWatch();
  const token = watchToken;
  void loadPlayerStore().then(({ usePlayerStore }) => {
    if (token !== watchToken || useSleepStore.getState().mode !== mode) return;
    if (mode === "album") albumAnchor = albumAnchorFor(usePlayerStore.getState());
    unsubscribePlayer = usePlayerStore.subscribe((snapshot) => {
      if (token !== watchToken) return;
      onPlayerSnapshot(mode, snapshot, usePlayerStore);
    });
    // Snapshot events are throttled to 4 Hz; a direct read at 100 ms is what makes the
    // end-of-track window dependable even when a long scan or a busy frame delays a tick.
    watchTimer = setInterval(() => {
      if (token !== watchToken) return;
      onPlayerSnapshot(mode, usePlayerStore.getState(), usePlayerStore);
    }, SLEEP_WATCH_INTERVAL_MS);
  });
}

function fireCountdown(): void {
  handle = null;
  useSleepStore.setState({ mode: "off", endsAt: null, minutes: null });
  // Import lazily: the playback store owns the engine, and the timer is a leaf.
  void loadPlayerStore().then(({ usePlayerStore }) => pauseIfPlaying(usePlayerStore));
}

function resetSleep(): void {
  clearCountdown();
  stopPlayerWatch();
  useSleepStore.setState({ mode: "off", endsAt: null, minutes: null });
}

export const useSleepStore = create<SleepState>((set) => ({
  mode: "off",
  endsAt: null,
  minutes: null,
  setSleepTimer(minutes) {
    clearCountdown();
    stopPlayerWatch();
    if (minutes === null) {
      set({ mode: "off", endsAt: null, minutes: null });
      return;
    }
    const endsAt = Date.now() + minutes * 60_000;
    set({ mode: "minutes", endsAt, minutes });
    handle = setTimeout(fireCountdown, minutes * 60_000);
  },
  setSleepMode(mode) {
    if (mode === "off") {
      resetSleep();
      return;
    }
    clearCountdown();
    set({ mode, endsAt: null, minutes: null });
    armPlayerWatch(mode);
  },
}));

/** "Sleep in 14:32" — mm:ss, clamped at zero for the last tick. */
export function formatSleepRemaining(endsAt: number, now: number = Date.now()): string {
  const remaining = Math.max(0, endsAt - now);
  const totalSeconds = Math.ceil(remaining / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
