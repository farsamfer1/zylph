/**
 * The audio engine contract.
 *
 * This file is the seam that lets the Web Audio deck scheduler be replaced by an
 * ffmpeg-PCM backend later without touching the store or the UI: the engine and the
 * stores only know `PlaybackBackend`. Everything here is types and pure constants —
 * no Web Audio, no DOM, no Electron, so the scheduler/gain tests import it in Node.
 *
 * Player-domain types (`PlayerSnapshot`, `QueueItem`, `PlayerCommand`, `RepeatMode`,
 * `ReplayGainMode`) live here because `src/shared/types/player.ts` belongs to the IPC
 * contract; they follow the same definitions as the player channels.
 */
import type { Codec, Id } from "../../shared/types/common";

// ---------------------------------------------------------------------------
// Backend contract (§5.10)
// ---------------------------------------------------------------------------

export type DeckSlot = "A" | "B";

export type BackendErrorCode =
  | "LOAD_FAILED"
  | "DECODE_FAILED"
  | "FILE_MISSING"
  | "DEVICE_LOST"
  | "CONTEXT_SUSPENDED";

export interface BackendTrack {
  trackId: Id;
  /** `zylph-media://track/<id>` — the backend never sees a filesystem path. */
  url: string;
  durationMs: number;
  gainTrackDb: number | null;
  gainAlbumDb: number | null;
  codec: Codec;
}

export interface BackendInitOptions {
  replayGain: ReplayGainMode;
  volume: number;
  muted: boolean;
  eqEnabled: boolean;
  eqGainsDb: number[];
  onSlotEnded: (slot: DeckSlot) => void;
  onSlotError: (slot: DeckSlot, code: BackendErrorCode, message: string) => void;
}

export interface BackendCapabilities {
  readonly kind: "webaudio-decks" | "ffmpeg-pcm";
  /** `'masked'` = 180 ms overlap masks the element switch; `'sample-accurate'` = contiguous PCM. */
  readonly gapless: "masked" | "sample-accurate";
  readonly analyser: boolean;
  readonly sinkSwitchable: boolean;
}

/**
 * Everything the engine may ask of an audio output. `load` resolves once the deck can play
 * and rejects with a `BackendErrorCode` prefix (or a `PlaybackBackendError`); the engine
 * maps that code onto player errors, missing-track marking and auto-skip.
 */
export interface PlaybackBackend {
  readonly capabilities: BackendCapabilities;
  init(options: BackendInitOptions): Promise<void>;
  /** Resolves when readyState >= HAVE_FUTURE_DATA; rejects with a BackendErrorCode prefix. */
  load(slot: DeckSlot, track: BackendTrack): Promise<void>;
  /** Resolves on the element's `playing` event. */
  play(slot: DeckSlot): Promise<void>;
  pause(slot: DeckSlot): void;
  seek(slot: DeckSlot, positionMs: number): void;
  /** ms, element truth. */
  position(slot: DeckSlot): number;
  duration(slot: DeckSlot): number;
  setGain(slot: DeckSlot, gain: number, rampMs: number): void;
  /** Equal-power envelopes via setValueCurveAtTime; pauses `from` when the fade completes. */
  crossfade(from: DeckSlot, to: DeckSlot, durationMs: number): void;
  setVolume(volume: number, muted: boolean): void;
  setReplayGain(mode: ReplayGainMode): void;
  setEq(enabled: boolean, gainsDb: number[]): void;
  /** Null when the output has no analyser (ffmpeg-PCM backend, or a closed context). */
  readAnalyser(target: Uint8Array): Uint8Array | null;
  setSink(deviceId: string | null): Promise<void>;
  suspend(): Promise<void>;
  resume(): Promise<void>;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Player domain (§6.3 src/shared/types/player.ts — see file header)
// ---------------------------------------------------------------------------

export type PlaybackStatus = "idle" | "loading" | "playing" | "paused" | "ended" | "error";

export type PlayerErrorCode = BackendErrorCode | "UNKNOWN";

export interface PlayerError {
  trackId: Id | null;
  code: PlayerErrorCode;
  message: string;
  recoverable: boolean;
}

export type ReplayGainMode = "off" | "track" | "album";

export type RepeatMode = "off" | "one" | "all";

export type PlayHistorySource = "library" | "album" | "artist" | "playlist" | "queue" | "search";

/** The flat, structural slice of a track the queue needs — no DB row, no path. */
export interface QueueItem {
  trackId: Id;
  title: string;
  artistName: string;
  albumTitle: string;
  durationMs: number;
  artId: Id | null;
  gainTrackDb: number | null;
  gainAlbumDb: number | null;
  codec: Codec;
  missing: boolean;
}

export interface PlayerSnapshot {
  status: PlaybackStatus;
  trackId: Id | null;
  title: string | null;
  artistName: string | null;
  albumTitle: string | null;
  artId: Id | null;
  durationMs: number;
  positionMs: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  eqEnabled: boolean;
  crossfadeMs: number;
  replayGain: ReplayGainMode;
  error: PlayerError | null;
}

export type PlayerCommand =
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "stop" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seek"; positionMs: number }
  | { type: "seekBy"; deltaMs: number }
  | { type: "setVolume"; volume: number }
  | { type: "adjustVolume"; delta: number }
  | { type: "setMuted"; muted: boolean }
  | { type: "setShuffle"; enabled: boolean }
  | { type: "setRepeat"; mode: RepeatMode }
  | { type: "cycleRepeat" }
  | { type: "setEqEnabled"; enabled: boolean }
  | { type: "setEqGain"; band: number; gainDb: number }
  | { type: "setCrossfadeMs"; ms: number }
  | { type: "focusWindow" };

export interface DispatchResult {
  accepted: boolean;
}

/** Queue truth owned by the engine; `queueStore` mirrors this (§5.5, §7). */
export interface QueueState {
  items: QueueItem[];
  /** Permutation of item indices; `order[cursor]` is the playing item. */
  order: number[];
  cursor: number;
  /** Order positions already played, oldest first. */
  history: number[];
  source: PlayHistorySource;
  shuffle: boolean;
  repeat: RepeatMode;
}

/** Engine-owned playback settings the UI mirrors (persisted by settingsStore in M3). */
export interface EngineSettings {
  volume: number;
  muted: boolean;
  eqEnabled: boolean;
  eqGainsDb: number[];
  crossfadeMs: number;
  replayGain: ReplayGainMode;
}

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  volume: 0.8,
  muted: false,
  eqEnabled: false,
  eqGainsDb: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  crossfadeMs: 0,
  replayGain: "off",
};
