/**
 * The one audio graph.
 *
 *   deck A -> MediaElementAudioSourceNode -> deckGainA \
 *   deck B -> MediaElementAudioSourceNode -> deckGainB / -> mixBus
 *     -> eq0..eq9 (peaking, 10 bands, series)
 *     -> limiter (safety net: -3 dBFS, ratio 20)
 *     -> masterGain (volume^2, mute -> 0)
 *     -> analyser (fft 2048, smoothing 0.8) -> destination
 *
 * Built once per `AudioContext` and rebuilt only for device-loss recovery. Takes a
 * `BaseAudioContext` so the exact same builder runs in the realtime context and in the
 * e2e probe's `OfflineAudioContext` (that is how the EQ chain is proven, not by ear).
 */
import { effectiveEqGains, EQ_FREQUENCIES_HZ, EQ_Q, masterGain, VOLUME_RAMP_MS } from "../gainStage";
import type { DeckSlot } from "../types";

export const LIMITER_THRESHOLD_DB = -3;
export const LIMITER_KNEE_DB = 0;
export const LIMITER_RATIO = 20;
export const LIMITER_ATTACK_S = 0.003;
export const LIMITER_RELEASE_S = 0.25;
export const ANALYSER_FFT_SIZE = 2048;
export const ANALYSER_SMOOTHING = 0.8;

export interface AudioGraph {
  readonly context: BaseAudioContext;
  /** Static per-deck gain (ReplayGain); crossfade envelopes are scheduled on the same params. */
  readonly deckGains: Record<DeckSlot, GainNode>;
  readonly mixBus: GainNode;
  /** Exactly `EQ_FREQUENCIES_HZ.length` peaking filters, in series. */
  readonly eq: readonly BiquadFilterNode[];
  readonly limiter: DynamicsCompressorNode;
  readonly masterGain: GainNode;
  readonly analyser: AnalyserNode;
}

/** Builds and connects the whole graph inside `context`; returns handle for mutation/disposal. */
export function buildGraph(context: BaseAudioContext): AudioGraph {
  const deckGains: Record<DeckSlot, GainNode> = {
    A: context.createGain(),
    B: context.createGain(),
  };
  const mixBus = context.createGain();
  const eq = EQ_FREQUENCIES_HZ.map((frequency) => {
    const band = context.createBiquadFilter();
    band.type = "peaking";
    band.frequency.value = frequency;
    band.Q.value = EQ_Q;
    band.gain.value = 0;
    return band;
  });
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = LIMITER_THRESHOLD_DB;
  limiter.knee.value = LIMITER_KNEE_DB;
  limiter.ratio.value = LIMITER_RATIO;
  limiter.attack.value = LIMITER_ATTACK_S;
  limiter.release.value = LIMITER_RELEASE_S;
  const master = context.createGain();
  master.gain.value = 1;
  const analyser = context.createAnalyser();
  analyser.fftSize = ANALYSER_FFT_SIZE;
  analyser.smoothingTimeConstant = ANALYSER_SMOOTHING;

  deckGains.A.connect(mixBus);
  deckGains.B.connect(mixBus);
  let tail: AudioNode = mixBus;
  for (const band of eq) {
    tail.connect(band);
    tail = band;
  }
  tail.connect(limiter);
  limiter.connect(master);
  master.connect(analyser);
  analyser.connect(context.destination);

  return { context, deckGains, mixBus, eq, limiter, masterGain: master, analyser };
}

/** Static deck gain (ReplayGain factor) — crossfades multiply this (§5.6). */
export function setDeckGain(graph: AudioGraph, slot: DeckSlot, gain: number, rampMs = 0): void {
  const param = graph.deckGains[slot].gain;
  if (rampMs > 0) {
    rampParam(param, gain, rampMs, graph.context);
  } else {
    param.cancelScheduledValues(graph.context.currentTime);
    param.setValueAtTime(gain, graph.context.currentTime);
  }
}

/** Master gain from volume/mute; default 15 ms `setTargetAtTime` (§5.6). */
export function setMasterGain(
  graph: AudioGraph,
  volume: number,
  muted: boolean,
  rampMs = VOLUME_RAMP_MS,
): void {
  const target = masterGain(volume, muted);
  if (rampMs > 0) {
    rampParam(graph.masterGain.gain, target, rampMs, graph.context);
  } else {
    graph.masterGain.gain.cancelScheduledValues(graph.context.currentTime);
    graph.masterGain.gain.setValueAtTime(target, graph.context.currentTime);
  }
}

/**
 * EQ gains: enabled bands ramp to their clamped dB value in 20 ms; disabling ramps every band
 * to 0 dB over 50 ms instead of bypassing the chain (click-free, no rebuild — §5.7).
 */
export function applyEqGains(graph: AudioGraph, gainsDb: readonly number[], enabled: boolean, rampMs?: number): void {
  const gains = effectiveEqGains(enabled, gainsDb);
  const ramp = rampMs ?? (enabled ? 20 : 50);
  graph.eq.forEach((band, index) => {
    rampParam(band.gain, gains[index] as number, ramp, graph.context);
  });
}

/** `setTargetAtTime` with a 3x time-constant so a "15 ms ramp" audibly settles in ~15 ms. */
export function rampParam(param: AudioParam, target: number, rampMs: number, context: BaseAudioContext): void {
  const now = context.currentTime;
  param.cancelScheduledValues(now);
  param.setTargetAtTime(target, now, Math.max(0.001, rampMs / 1000 / 3));
}

/** Detaches the graph from the context (used before a device-loss rebuild). */
export function disconnectGraph(graph: AudioGraph): void {
  graph.analyser.disconnect();
  graph.masterGain.disconnect();
  graph.limiter.disconnect();
  for (const band of graph.eq) band.disconnect();
  graph.mixBus.disconnect();
  graph.deckGains.A.disconnect();
  graph.deckGains.B.disconnect();
}
