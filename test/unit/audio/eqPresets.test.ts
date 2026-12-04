/**
 * The inspector seeds its EQ controls from the engine, so the preset table has to be pure and
 * matchable: a restored Warm curve must be labelled "Warm", and an edited curve "Custom".
 */
import { describe, expect, it } from "vitest";
import { EQ_BAND_COUNT, EQ_PRESETS, FLAT_EQ_GAINS, presetNameFor } from "../../../src/renderer/audio/eqPresets";

describe("equalizer presets", () => {
  it("every preset has one gain per band", () => {
    for (const [name, gains] of Object.entries(EQ_PRESETS)) {
      expect(gains, name).toHaveLength(EQ_BAND_COUNT);
    }
  });

  it("round-trips each preset name", () => {
    for (const name of Object.keys(EQ_PRESETS)) {
      expect(presetNameFor(EQ_PRESETS[name] as number[]), name).toBe(name);
    }
  });

  it("labels an unknown or malformed curve as Custom", () => {
    const edited = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    expect(presetNameFor(edited)).toBe("Custom");
    expect(presetNameFor([0, 0, 0])).toBe("Custom");
    expect(presetNameFor([])).toBe("Custom");
  });

  it("flat gains are the Flat preset", () => {
    expect(presetNameFor(FLAT_EQ_GAINS)).toBe("Flat");
    expect(presetNameFor([...FLAT_EQ_GAINS])).toBe("Flat");
  });
});
