/**
 * Pure crossfade envelopes.
 *
 * Equal-power pair: `gA = cos(theta * PI/2)`, `gB = sin(theta * PI/2)`, sampled once into
 * 256 points and handed to `AudioParam.setValueCurveAtTime` by the backend — the audio path
 * never ticks per frame. No Web Audio imports: the curves are unit-tested in Node and the
 * maths (`gA^2 + gB^2 = 1`) is the invariant the human ear-test listens for.
 */
import type { DeckSlot } from "../types";

/** §5.4: one 256-point curve per fade, scheduled once. */
export const FADE_CURVE_POINTS = 256;

export interface FadeCurves {
  /** Fading-out deck: 1 -> 0. */
  from: Float32Array;
  /** Fading-in deck: 0 -> 1. */
  to: Float32Array;
}

/**
 * Equal-power fade-over-fade pair sampled at `points` positions (inclusive of both ends).
 * `theta = t / (points - 1)`, so `from[0] === 1`, `from[last] === 0` and their squares sum
 * to 1 everywhere (the law that keeps perceived loudness monotonic).
 */
export function equalPowerCurves(points: number = FADE_CURVE_POINTS): FadeCurves {
  const count = Math.max(2, Math.floor(points));
  const from = new Float32Array(count);
  const to = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    const theta = index / (count - 1);
    from[index] = Math.cos(theta * (Math.PI / 2));
    to[index] = Math.sin(theta * (Math.PI / 2));
  }
  return { from, to };
}

/** Multiplies a curve by the deck's static (ReplayGain) gain without mutating the source. */
export function scaleCurve(curve: Float32Array, factor: number): Float32Array {
  const scaled = new Float32Array(curve.length);
  for (let index = 0; index < curve.length; index += 1) {
    scaled[index] = (curve[index] as number) * factor;
  }
  return scaled;
}

/** The two curves a crossfade schedules, already multiplied by each deck's static gain. */
export function crossfadeCurves(
  fromStaticGain: number,
  toStaticGain: number,
  points: number = FADE_CURVE_POINTS,
): FadeCurves {
  const curves = equalPowerCurves(points);
  return { from: scaleCurve(curves.from, fromStaticGain), to: scaleCurve(curves.to, toStaticGain) };
}

/** Deck polarity helper: the standby deck is always the other one. */
export function otherSlot(slot: DeckSlot): DeckSlot {
  return slot === "A" ? "B" : "A";
}
