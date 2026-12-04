/**
 * `PlaybackBackend` implementation on two media-element decks + one Web Audio graph
 *.
 *
 * This is the only file that touches `AudioContext`/`HTMLMediaElement`. The engine talks
 * to it through the `PlaybackBackend` interface, so an ffmpeg-PCM backend can replace the
 * whole module without the store or UI noticing.
 *
 * `context` and `createElement` are injectable so the deck-level behaviour can be exercised
 * with fakes; the real graph is proven in Electron by `test/e2e/audio-probe.spec.ts` using an
 * `OfflineAudioContext` (there is no audio device on a headless machine).
 */
import { backendError, describeError } from "../errors";
import { deckGain as replayGainLinear, DECK_GAIN_RAMP_MS, normalizeEqGains } from "../gainStage";
import type {
  BackendCapabilities,
  BackendErrorCode,
  BackendInitOptions,
  BackendTrack,
  DeckSlot,
  PlaybackBackend,
  ReplayGainMode,
} from "../types";
import { crossfadeCurves } from "./curves";
import { WebAudioDeck, type MediaElementLike } from "./deck";
import {
  applyEqGains,
  buildGraph,
  disconnectGraph,
  setDeckGain,
  setMasterGain,
  type AudioGraph,
} from "./graph";

export interface WebAudioBackendDeps {
  /** Reuse a context (tests, device-loss rebuilds); otherwise one is created in `init`. */
  context?: AudioContext;
  createElement?: () => HTMLAudioElement;
}

type SinkSwitchingContext = AudioContext & { setSinkId?: (sinkId: string) => Promise<void> };

export class WebAudioBackend implements PlaybackBackend {
  readonly capabilities: BackendCapabilities;

  private readonly deps: WebAudioBackendDeps;
  private context: AudioContext | null = null;
  private graph: AudioGraph | null = null;
  private decks: Record<DeckSlot, WebAudioDeck> | null = null;
  private options: BackendInitOptions | null = null;
  private replayGainMode: ReplayGainMode = "off";
  private readonly staticGain: Record<DeckSlot, number> = { A: 1, B: 1 };
  private fadeEndTimer: ReturnType<typeof setTimeout> | null = null;
  private fadeGeneration = 0;
  private disposed = false;

  constructor(deps: WebAudioBackendDeps = {}) {
    this.deps = deps;
    const sinkSwitchable =
      typeof AudioContext !== "undefined" && typeof (AudioContext.prototype as SinkSwitchingContext).setSinkId === "function";
    this.capabilities = {
      kind: "webaudio-decks",
      gapless: "masked",
      analyser: true,
      sinkSwitchable,
    };
  }

  async init(options: BackendInitOptions): Promise<void> {
    if (this.disposed) throw backendError("CONTEXT_SUSPENDED", "backend was disposed");
    this.options = options;
    this.replayGainMode = options.replayGain;

    const context = this.deps.context ?? new AudioContext({ latencyHint: "playback" });
    this.context = context;
    const graph = buildGraph(context);
    this.graph = graph;
    setMasterGain(graph, options.volume, options.muted, 0);
    applyEqGains(graph, normalizeEqGains(options.eqGainsDb), options.eqEnabled, 0);

    const createElement = this.deps.createElement ?? ((): HTMLAudioElement => document.createElement("audio"));
    const callbacks = {
      onEnded: (slot: DeckSlot): void => options.onSlotEnded(slot),
      onError: (slot: DeckSlot, code: BackendErrorCode, message: string): void =>
        options.onSlotError(slot, code, message),
    };
    const decks: Partial<Record<DeckSlot, WebAudioDeck>> = {};
    for (const slot of ["A", "B"] as const) {
      decks[slot] = new WebAudioDeck(slot, {
        createElement,
        connect: (element: HTMLAudioElement): void => {
          const source = context.createMediaElementSource(element as unknown as HTMLMediaElement);
          source.connect(graph.deckGains[slot]);
        },
        callbacks,
      });
    }
    this.decks = decks as Record<DeckSlot, WebAudioDeck>;
  }

  async load(slot: DeckSlot, track: BackendTrack): Promise<void> {
    const deck = this.deck(slot);
    await deck.load(track);
    this.staticGain[slot] = replayGainLinear(track.gainTrackDb, track.gainAlbumDb, this.replayGainMode);
    setDeckGain(this.requireGraph(), slot, this.staticGain[slot], 0);
  }

  async play(slot: DeckSlot): Promise<void> {
    await this.deck(slot).play();
  }

  pause(slot: DeckSlot): void {
    this.deck(slot).pause();
  }

  seek(slot: DeckSlot, positionMs: number): void {
    this.deck(slot).seek(positionMs);
  }

  position(slot: DeckSlot): number {
    return this.deck(slot).position();
  }

  duration(slot: DeckSlot): number {
    return this.deck(slot).duration();
  }

  setGain(slot: DeckSlot, gain: number, rampMs: number): void {
    this.staticGain[slot] = gain;
    setDeckGain(this.requireGraph(), slot, gain, rampMs);
  }

  /**
   * Equal-power envelopes for both decks, scheduled once (`setValueCurveAtTime`, 256 points),
   * then pauses the outgoing deck when the fade completes (§5.4). The static ReplayGain gains
   * are multiplied into the curves, so a faded-in deck ends at its normal level.
   */
  crossfade(from: DeckSlot, to: DeckSlot, durationMs: number): void {
    const graph = this.requireGraph();
    const context = this.requireContext();
    const now = context.currentTime;
    const durationSec = Math.max(0, durationMs) / 1000;
    const fromParam = graph.deckGains[from].gain;
    const toParam = graph.deckGains[to].gain;
    const curves = crossfadeCurves(this.staticGain[from], this.staticGain[to]);
    const generation = ++this.fadeGeneration;
    if (this.fadeEndTimer !== null) clearTimeout(this.fadeEndTimer);

    fromParam.cancelScheduledValues(now);
    toParam.cancelScheduledValues(now);
    if (durationSec <= 0) {
      fromParam.setValueAtTime(0, now);
      toParam.setValueAtTime(this.staticGain[to], now);
    } else {
      fromParam.setValueCurveAtTime(curves.from, now, durationSec);
      toParam.setValueCurveAtTime(curves.to, now, durationSec);
    }

    const fromDeck = this.deck(from);
    this.fadeEndTimer = setTimeout(() => {
      if (generation !== this.fadeGeneration) return;
      fromDeck.pause();
      fromParam.setValueAtTime(0, context.currentTime);
      toParam.setValueAtTime(this.staticGain[to], context.currentTime);
    }, Math.max(0, durationMs) + 16);
  }

  /**
   * Volume can change before the first playback (arrow keys on a cold window). The engine
   * keeps the preference and passes it to `init`, so a missing graph is a no-op, not an error.
   */
  setVolume(volume: number, muted: boolean): void {
    const graph = this.graph;
    if (graph === null) return;
    setMasterGain(graph, volume, muted);
  }

  setReplayGain(mode: ReplayGainMode): void {
    this.replayGainMode = mode;
    const graph = this.graph;
    // The mode is captured in `this.replayGainMode` and applied by `init`.
    if (graph === null) return;
    for (const slot of ["A", "B"] as const) {
      const track = this.decks?.[slot]?.track ?? null;
      this.staticGain[slot] = replayGainLinear(track?.gainTrackDb ?? null, track?.gainAlbumDb ?? null, mode);
      setDeckGain(graph, slot, this.staticGain[slot], DECK_GAIN_RAMP_MS);
    }
  }

  setEq(enabled: boolean, gainsDb: number[]): void {
    const graph = this.graph;
    // EQ edits before the first playback are likewise applied by `init`.
    if (graph === null) return;
    applyEqGains(graph, normalizeEqGains(gainsDb), enabled);
  }

  readAnalyser(target: Uint8Array): Uint8Array | null {
    const graph = this.graph;
    if (graph === null) return null;
    try {
      graph.analyser.getByteFrequencyData(target as Uint8Array<ArrayBuffer>);
      return target;
    } catch {
      return null;
    }
  }

  async setSink(deviceId: string | null): Promise<void> {
    const context = this.requireContext() as SinkSwitchingContext;
    if (typeof context.setSinkId !== "function") {
      throw backendError("DEVICE_LOST", "audio output selection is not supported");
    }
    try {
      await context.setSinkId(deviceId ?? "");
    } catch (error) {
      throw backendError("DEVICE_LOST", describeError(error));
    }
  }

  async suspend(): Promise<void> {
    try {
      await this.requireContext().suspend();
    } catch (error) {
      throw backendError("CONTEXT_SUSPENDED", describeError(error));
    }
  }

  async resume(): Promise<void> {
    const context = this.context;
    if (context === null || context.state === "closed") {
      throw backendError("CONTEXT_SUSPENDED", "audio context is closed");
    }
    try {
      await context.resume();
    } catch (error) {
      throw backendError("CONTEXT_SUSPENDED", describeError(error));
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.fadeGeneration += 1;
    if (this.fadeEndTimer !== null) clearTimeout(this.fadeEndTimer);
    this.fadeEndTimer = null;
    if (this.decks !== null) {
      for (const slot of ["A", "B"] as const) this.decks[slot].dispose();
      this.decks = null;
    }
    if (this.graph !== null) {
      disconnectGraph(this.graph);
      this.graph = null;
    }
    const context = this.context;
    this.context = null;
    if (context !== null && context.state !== "closed") {
      try {
        await context.close();
      } catch {
        // Closing an already-interrupted context is not an error worth surfacing.
      }
    }
  }

  /** Exposed for the e2e probe and diagnostics; never used by the engine. */
  get audioContext(): AudioContext | null {
    return this.context;
  }

  private deck(slot: DeckSlot): WebAudioDeck {
    const decks = this.decks;
    if (decks === null) throw backendError("LOAD_FAILED", "backend is not initialised");
    return decks[slot];
  }

  private requireGraph(): AudioGraph {
    if (this.graph === null) throw backendError("CONTEXT_SUSPENDED", "audio graph is not built");
    return this.graph;
  }

  private requireContext(): AudioContext {
    if (this.context === null) throw backendError("CONTEXT_SUSPENDED", "audio context is not available");
    return this.context;
  }
}

/** Default backend factory used by the renderer wiring; injected into the engine. */
export function createWebAudioBackend(deps: WebAudioBackendDeps = {}): PlaybackBackend {
  return new WebAudioBackend(deps);
}

/** Re-exported so the store/UI can type media elements without importing the deck module. */
export type { MediaElementLike };
