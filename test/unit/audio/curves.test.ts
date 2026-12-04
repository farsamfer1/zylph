import { describe, expect, it } from "vitest";
import {
  FADE_CURVE_POINTS,
  crossfadeCurves,
  equalPowerCurves,
  otherSlot,
  scaleCurve,
} from "../../../src/renderer/audio/webaudio/curves";

/**
 * Equal-power crossfade envelopes.
 *
 * This is the objective half of the crossfade listen test: `gA² + gB² = 1` at every sample is
 * what keeps perceived loudness from dipping through the middle of a fade. A linear pair sums
 * to 1 in amplitude and therefore drops ~3 dB in power half-way through — the classic audible
 * "hole" a listener reports. The curves are scheduled once via setValueCurveAtTime, so this
 * maths is the whole behaviour.
 */

const EPSILON = 1e-6;

describe("equal-power crossfade curves", () => {
  it("samples 256 points as documented", () => {
    const curves = equalPowerCurves();
    expect(FADE_CURVE_POINTS).toBe(256);
    expect(curves.from.length).toBe(256);
    expect(curves.to.length).toBe(256);
  });

  it("holds gA² + gB² = 1 at every point", () => {
    const { from, to } = equalPowerCurves();
    for (let index = 0; index < from.length; index += 1) {
      const power = (from[index] as number) ** 2 + (to[index] as number) ** 2;
      expect(power, `point ${index}`).toBeCloseTo(1, 6);
    }
  });

  it("starts fully on one deck and ends fully on the other, monotonically", () => {
    const { from, to } = equalPowerCurves();
    expect(from[0]).toBeCloseTo(1, EPSILON);
    expect(from.at(-1) ?? Number.NaN).toBeCloseTo(0, EPSILON);
    expect(to[0]).toBeCloseTo(0, EPSILON);
    expect(to.at(-1) ?? Number.NaN).toBeCloseTo(1, EPSILON);
    for (let index = 1; index < from.length; index += 1) {
      expect(from[index] as number).toBeLessThanOrEqual((from[index - 1] as number) + EPSILON);
      expect(to[index] as number).toBeGreaterThanOrEqual((to[index - 1] as number) - EPSILON);
    }
  });

  it("keeps the equal-power law when each deck carries a ReplayGain scale", () => {
    const fromGain = 0.5;
    const toGain = 2;
    const { from, to } = crossfadeCurves(fromGain, toGain);
    for (let index = 0; index < from.length; index += 1) {
      const normalised =
        ((from[index] as number) / fromGain) ** 2 + ((to[index] as number) / toGain) ** 2;
      expect(normalised, `point ${index}`).toBeCloseTo(1, 6);
    }
    // Endpoints land on each deck's own static gain, not on 1.
    expect(from[0]).toBeCloseTo(fromGain, EPSILON);
    expect(to.at(-1) ?? Number.NaN).toBeCloseTo(toGain, EPSILON);
  });

  it("scales without mutating the source curve", () => {
    const source = new Float32Array([1, 0.5, 0]);
    const scaled = scaleCurve(source, 0.25);
    expect(source[0]).toBe(1);
    expect(source[1]).toBe(0.5);
    expect(Array.from(scaled)).toEqual([0.25, 0.125, 0]);
  });

  it("never returns fewer than two points", () => {
    const curves = equalPowerCurves(1);
    expect(curves.from.length).toBe(2);
    expect(curves.from[0]).toBeCloseTo(1, 6);
    expect(curves.from[1]).toBeCloseTo(0, 6);
  });

  it("uses the free deck as the fade target", () => {
    expect(otherSlot("A")).toBe("B");
    expect(otherSlot("B")).toBe("A");
  });
});
