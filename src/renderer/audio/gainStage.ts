/**
 * Pure gain staging.
 *
 * Nothing here touches Web Audio: the backend turns these numbers into `GainNode` ramps,
 * tests call them directly. Rules:
 *  - deck gain = ReplayGain linear factor (1.0 when ReplayGain is off), clamped [0.1, 4.0];
 *  - master gain = volume^2, mute to 0;
 *  - EQ has exactly 10 peaking bands, gains clamped [-12, +12] dB.
 */
import type { ReplayGainMode } from "./types";

/** §5.6: `rgLinear = clamp(10^(rgDb/20), 0.1, 4.0)`. */
export const RG_LINEAR_MIN = 0.1;
export const RG_LINEAR_MAX = 4.0;

export const EQ_BAND_COUNT = 10;
export const EQ_GAIN_MIN_DB = -12;
export const EQ_GAIN_MAX_DB = 12;
/** §5.7: ten peaking filters in series at these centre frequencies. */
export const EQ_FREQUENCIES_HZ: readonly number[] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const EQ_Q = 1.41;

/** Ramp times (ms) from §5.6/§5.7: click-free changes, no node rebuilds. */
export const VOLUME_RAMP_MS = 15;
export const DECK_GAIN_RAMP_MS = 15;
export const EQ_RAMP_MS = 20;
export const EQ_DISABLE_RAMP_MS = 50;

/** §5.6: album mode prefers `gainAlbumDb`, track mode prefers `gainTrackDb`, then fall back. */
export function replayGainDb(
  trackDb: number | null,
  albumDb: number | null,
  mode: ReplayGainMode,
): number {
  if (mode === "off") return 0;
  const preferred = mode === "album" ? albumDb : trackDb;
  const fallback = mode === "album" ? trackDb : albumDb;
  return finiteOr(preferred, finiteOr(fallback, 0));
}

/** Linear deck gain for a track under the current ReplayGain mode, clamped to [0.1, 4.0]. */
export function deckGain(trackDb: number | null, albumDb: number | null, mode: ReplayGainMode): number {
  const db = replayGainDb(trackDb, albumDb, mode);
  if (db === 0) return 1;
  return clamp(Math.pow(10, db / 20), RG_LINEAR_MIN, RG_LINEAR_MAX);
}

/** `volume^2`, mute to 0; volume itself is clamped [0, 1]. */
export function masterGain(volume: number, muted: boolean): number {
  if (muted) return 0;
  const linear = clamp(finiteOr(volume, 0), 0, 1);
  return linear * linear;
}

export function clampVolume(volume: number): number {
  return clamp(finiteOr(volume, 0), 0, 1);
}

export function clampEqGain(gainDb: number): number {
  return clamp(finiteOr(gainDb, 0), EQ_GAIN_MIN_DB, EQ_GAIN_MAX_DB);
}

/** Exactly `EQ_BAND_COUNT` clamped values; missing bands are 0 dB (neutral). */
export function normalizeEqGains(gains: readonly number[] | null | undefined): number[] {
  const result = new Array<number>(EQ_BAND_COUNT).fill(0);
  if (!gains) return result;
  for (let band = 0; band < EQ_BAND_COUNT; band += 1) {
    result[band] = clampEqGain(gains[band] ?? 0);
  }
  return result;
}

/** EQ is bypassed by ramping every band to 0 dB, never by bypassing the node (§5.7). */
export function effectiveEqGains(enabled: boolean, gainsDb: readonly number[] | null | undefined): number[] {
  return enabled ? normalizeEqGains(gainsDb) : new Array<number>(EQ_BAND_COUNT).fill(0);
}

export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
