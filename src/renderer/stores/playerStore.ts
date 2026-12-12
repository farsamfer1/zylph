/**
 * Renderer player store: a thin mirror of the engine's snapshot.
 *
 * The engine owns playback truth; this file owns *no* playback logic. Every action is a
 * one-line delegation so the future UI (M3) can drive the engine without importing it:
 *
 *   const { playTracks, toggle, seek, setVolume } = usePlayerStore.getState();
 *   await playTracks(tracks, 0, "library");   // Track[] -> QueueItem[] -> engine.loadQueue
 *   await toggle();  seek(42_000);  setVolume(0.6);
 *   usePlayerStore.subscribe((state) => state.trackId);  // or a selector
 *
 * Wiring (M3): `attachPlayerEngine(createPlayerEngine())` once at renderer boot. The engine
 * is not created at import time: an `AudioContext` should be created on the first real
 * user-driven play, not while a module is being evaluated.
 */
import { create } from "zustand";
import type { Track } from "../../shared/types/track";
import { createWebAudioBackend } from "../audio/webaudio/backend";
import { ipc } from "../ipc/client";
import { PlaybackEngine } from "../audio/engine";
import { PLAYING_TICK_MS } from "../audio/scheduler";
import {
  DEFAULT_ENGINE_SETTINGS,
  type EngineSettings,
  type PlayerSnapshot,
  type PlayHistorySource,
  type QueueItem,
  type RepeatMode,
  type ReplayGainMode,
} from "../audio/types";
import { attachQueueMirror, detachQueueMirror } from "./queueStore";

export const IDLE_SNAPSHOT: PlayerSnapshot = {
  status: "idle",
  trackId: null,
  title: null,
  artistName: null,
  albumTitle: null,
  artId: null,
  durationMs: 0,
  positionMs: 0,
  volume: DEFAULT_ENGINE_SETTINGS.volume,
  muted: DEFAULT_ENGINE_SETTINGS.muted,
  shuffle: false,
  repeat: "off",
  eqEnabled: DEFAULT_ENGINE_SETTINGS.eqEnabled,
  crossfadeMs: DEFAULT_ENGINE_SETTINGS.crossfadeMs,
  replayGain: DEFAULT_ENGINE_SETTINGS.replayGain,
  error: null,
};

/** The `QueueItem` slice of a library `Track` the engine needs; no path, no DB row. */
export function queueItemFromTrack(track: Track): QueueItem {
  return {
    trackId: track.id,
    title: track.title,
    artistName: track.artistName,
    albumTitle: track.albumTitle,
    durationMs: track.durationMs,
    artId: track.artId,
    gainTrackDb: track.gainTrackDb,
    gainAlbumDb: track.gainAlbumDb,
    codec: track.codec,
    missing: track.missing,
  };
}

export interface PlayerStoreState extends PlayerSnapshot {
  /** Engine-only: called by the engine subscription, never by UI code. */
  applySnapshot(snapshot: PlayerSnapshot): void;
  playQueue(items: QueueItem[], startIndex?: number, source?: PlayHistorySource): Promise<void>;
  playTracks(tracks: Track[], startIndex?: number, source?: PlayHistorySource): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  toggle(): Promise<void>;
  next(): Promise<boolean>;
  previous(): Promise<boolean>;
  seek(positionMs: number): void;
  seekBy(deltaMs: number): void;
  setVolume(volume: number): void;
  adjustVolume(delta: number): void;
  setMuted(muted: boolean): void;
  setShuffle(enabled: boolean): void;
  setRepeat(mode: RepeatMode): void;
  cycleRepeat(): void;
  setEqEnabled(enabled: boolean): void;
  setEqGain(band: number, gainDb: number): void;
  setCrossfadeMs(ms: number): void;
  /** Empties the queue and stops playback (confirmed by the caller). */
  clearQueue(): void;
  setReplayGain(mode: ReplayGainMode): void;
  /** Routes playback to an output device; null means the system default. */
  setOutputDevice(deviceId: string | null): Promise<void>;
  /** Drives handoff deadlines; the attached engine ticker calls this every 250 ms. */
  tick(): Promise<void>;
}

let engine: PlaybackEngine | null = null;
let unsubscribe: (() => void) | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;

export function getPlayerEngine(): PlaybackEngine | null {
  return engine;
}

/** Builds the real Web Audio engine with the contract's defaults and the IPC side effects. */
export function createPlayerEngine(options: { settings?: Partial<EngineSettings> } = {}): PlaybackEngine {
  return new PlaybackEngine({
    createBackend: () => createWebAudioBackend(),
    settings: options.settings,
    // A failed file is marked missing in the index so the library stops offering it (§5.9).
    onTrackMissing: (trackId) => {
      void ipc.markMissing(trackId).catch(() => undefined);
    },
    // One finished play session -> history row (+ play_count when it counted).
    onPlayFinished: (entry) => {
      void ipc.history.record(entry).catch(() => undefined);
    },
  });
}

/**
 * Binds a store to an engine: initial snapshot, live mirror, queue mirror and the 250 ms
 * handoff tick. Returns a detach function (also usable for tests / HMR cleanup).
 */
export function attachPlayerEngine(nextEngine: PlaybackEngine): () => void {
  detachPlayerEngine();
  engine = nextEngine;
  usePlayerStore.getState().applySnapshot(nextEngine.getSnapshot());
  unsubscribe = nextEngine.subscribe((snapshot) => usePlayerStore.getState().applySnapshot(snapshot));
  attachQueueMirror(nextEngine);
  ticker = setInterval(() => {
    void nextEngine.tick();
  }, PLAYING_TICK_MS);
  return detachPlayerEngine;
}

export function detachPlayerEngine(): void {
  unsubscribe?.();
  unsubscribe = null;
  detachQueueMirror();
  if (ticker !== null) {
    clearInterval(ticker);
    ticker = null;
  }
  engine = null;
}

export const usePlayerStore = create<PlayerStoreState>()((set) => ({
  ...IDLE_SNAPSHOT,
  applySnapshot: (snapshot) => set({ ...snapshot }),
  playQueue: async (items, startIndex = 0, source = "queue") => {
    await engine?.loadQueue(items, startIndex, source);
  },
  playTracks: async (tracks, startIndex = 0, source = "queue") => {
    // Missing rows have no file to play: queueing them only earns a load failure (and five
    // in a row stops the transport). Several callers pass a whole list with the clicked row
    // as the start, so filter centrally and remap the start to the same track when playable.
    const playable = tracks.filter((track) => !track.missing);
    if (playable.length === 0) return;
    let start = playable.findIndex((track) => track.id === tracks[startIndex]?.id);
    if (start < 0) {
      const after = tracks.findIndex((track, index) => index >= startIndex && !track.missing);
      start = after >= 0 ? tracks.slice(0, after).filter((track) => !track.missing).length : 0;
    }
    await engine?.loadQueue(playable.map(queueItemFromTrack), start, source);
  },
  play: async () => {
    await engine?.play();
  },
  pause: () => engine?.pause(),
  toggle: async () => {
    await engine?.toggle();
  },
  next: async () => (engine === null ? false : engine.next()),
  previous: async () => (engine === null ? false : engine.previous()),
  seek: (positionMs) => engine?.seek(positionMs),
  seekBy: (deltaMs) => engine?.seekBy(deltaMs),
  setVolume: (volume) => engine?.setVolume(volume),
  adjustVolume: (delta) => engine?.adjustVolume(delta),
  setMuted: (muted) => engine?.setMuted(muted),
  setShuffle: (enabled) => engine?.setShuffle(enabled),
  setRepeat: (mode) => engine?.setRepeat(mode),
  cycleRepeat: () => engine?.cycleRepeat(),
  setEqEnabled: (enabled) => engine?.setEqEnabled(enabled),
  setEqGain: (band, gainDb) => engine?.setEqGain(band, gainDb),
  setCrossfadeMs: (ms) => engine?.setCrossfadeMs(ms),
  clearQueue: () => engine?.clearQueue(),
  setReplayGain: (mode) => engine?.setReplayGain(mode),
  setOutputDevice: async (deviceId) => {
    await engine?.setOutputDevice(deviceId);
  },
  tick: async () => {
    await engine?.tick();
  },
}));
