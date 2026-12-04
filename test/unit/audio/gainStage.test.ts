/**
 * Pure gain staging + crossfade envelope maths.
 */
import { describe, expect, it } from "vitest";
import {
  EQ_BAND_COUNT,
  EQ_GAIN_MAX_DB,
  EQ_GAIN_MIN_DB,
  clampEqGain,
  deckGain,
  effectiveEqGains,
  masterGain,
  normalizeEqGains,
  replayGainDb,
} from "../../../src/renderer/audio/gainStage";
import {
  FADE_CURVE_POINTS,
  crossfadeCurves,
  equalPowerCurves,
  otherSlot,
  scaleCurve,
} from "../../../src/renderer/audio/webaudio/curves";

describe("ReplayGain deck gain (§5.6)", () => {
  it("is exactly 1.0 when ReplayGain is off, regardless of tags", () => {
    expect(replayGainDb(-13, -7, "off")).toBe(0);
    expect(deckGain(-13, -7, "off")).toBe(1);
    expect(deckGain(Number.NaN, 4, "off")).toBe(1);
  });

  it("prefers the track value in track mode and the album value in album mode", () => {
    expect(replayGainDb(-6, -3, "track")).toBe(-6);
    expect(replayGainDb(-6, -3, "album")).toBe(-3);
    expect(deckGain(-6, null, "track")).toBeCloseTo(Math.pow(10, -6 / 20), 10);
    expect(deckGain(null, -3, "album")).toBeCloseTo(Math.pow(10, -3 / 20), 10);
  });

  it("falls back to the other gain before 0 dB", () => {
    expect(replayGainDb(null, -5, "track")).toBe(-5);
    expect(replayGainDb(-5, null, "album")).toBe(-5);
    expect(replayGainDb(null, null, "track")).toBe(0);
    expect(deckGain(null, null, "album")).toBe(1);
  });

  it("clamps linear gain to [0.1, 4.0] and treats garbage as 0 dB", () => {
    expect(deckGain(40, null, "track")).toBe(4);
    expect(deckGain(-60, null, "track")).toBe(0.1);
    expect(deckGain(Number.NaN, null, "track")).toBe(1);
    expect(deckGain(0, null, "track")).toBe(1);
  });
});

describe("master gain (§5.6)", () => {
  it("is volume squared and mutes to exactly 0", () => {
    expect(masterGain(1, false)).toBe(1);
    expect(masterGain(0.5, false)).toBe(0.25);
    expect(masterGain(0.8, false)).toBeCloseTo(0.64, 10);
    expect(masterGain(0.8, true)).toBe(0);
  });

  it("clamps volume to [0, 1] and shuts up on NaN", () => {
    expect(masterGain(3, false)).toBe(1);
    expect(masterGain(-1, false)).toBe(0);
    expect(masterGain(Number.NaN, false)).toBe(0);
  });
});

describe("EQ bands (§5.7)", () => {
  it("clamps each band to [-12, +12] dB", () => {
    expect(clampEqGain(99)).toBe(EQ_GAIN_MAX_DB);
    expect(clampEqGain(-99)).toBe(EQ_GAIN_MIN_DB);
    expect(clampEqGain(Number.NaN)).toBe(0);
  });

  it("always produces exactly 10 bands, padding missing values with 0 dB", () => {
    expect(normalizeEqGains([1, 2, 3]).length).toBe(EQ_BAND_COUNT);
    expect(normalizeEqGains([1, 2, 3]).slice(3)).toEqual(new Array(7).fill(0));
    expect(normalizeEqGains(null)).toEqual(new Array(EQ_BAND_COUNT).fill(0));
    expect(normalizeEqGains([99, -99, Number.NaN]).slice(0, 3)).toEqual([12, -12, 0]);
  });

  it("disabling EQ passes the flat 0 dB curve instead of bypassing nodes", () => {
    const gains = new Array(EQ_BAND_COUNT).fill(6);
    expect(effectiveEqGains(false, gains)).toEqual(new Array(EQ_BAND_COUNT).fill(0));
    expect(effectiveEqGains(true, gains)).toEqual(gains);
  });
});

describe("equal-power crossfade envelopes (§5.4)", () => {
  it("samples 256 points from 1->0 and 0->1 with matching endpoints", () => {
    const { from, to } = equalPowerCurves();
    expect(from.length).toBe(FADE_CURVE_POINTS);
    expect(to.length).toBe(FADE_CURVE_POINTS);
    expect(from[0]).toBeCloseTo(1, 6);
    expect(to[0]).toBeCloseTo(0, 6);
    expect(from.at(-1)).toBeCloseTo(0, 6);
    expect(to.at(-1)).toBeCloseTo(1, 6);
  });

  it("keeps gA^2 + gB^2 = 1 across the whole fade (the law that prevents a loudness dip)", () => {
    const { from, to } = equalPowerCurves();
    for (let index = 0; index < from.length; index += 1) {
      expect((from[index] as number) ** 2 + (to[index] as number) ** 2).toBeCloseTo(1, 3);
    }
  });

  it("is monotonic in both directions", () => {
    const { from, to } = equalPowerCurves();
    for (let index = 1; index < from.length; index += 1) {
      expect(from[index] as number).toBeLessThanOrEqual(from[index - 1] as number);
      expect(to[index] as number).toBeGreaterThanOrEqual(to[index - 1] as number);
    }
  });

  it("multiplies in the decks' static gains and returns new arrays", () => {
    const curves = equalPowerCurves(8);
    const scaled = scaleCurve(curves.from, 0.5);
    expect(scaled[0]).toBeCloseTo(0.5, 6);
    expect(curves.from[0]).toBeCloseTo(1, 6); // source not mutated
    const faded = crossfadeCurves(0.5, 2, 8);
    expect(faded.from[0]).toBeCloseTo(0.5, 6);
    expect(faded.to.at(-1)).toBeCloseTo(2, 6);
  });

  it("knows the standby deck is the other one", () => {
    expect(otherSlot("A")).toBe("B");
    expect(otherSlot("B")).toBe("A");
  });
});
