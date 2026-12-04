/**
 * Ten-band equalizer presets, shared by the immersive view's audio inspector.
 *
 * The band gains live in the engine (and are persisted with the session); the UI must be able
 * to *seed* itself from those values, so the preset table and the "which preset is this?"
 * matching are pure data + one function, not view state. Keeping them here also makes the
 * matching testable without a DOM.
 */

/** Matches `EQ_FREQUENCIES_HZ` in `gainStage.ts` (31 Hz … 16 kHz), ordered low → high. */
export const EQ_BAND_COUNT = 10;

export const FLAT_EQ_GAINS: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

export const EQ_PRESETS: Readonly<Record<string, readonly number[]>> = {
  Flat: FLAT_EQ_GAINS,
  Warm: [3, 2.5, 1.5, 0.5, 0, -0.5, -1, -1.5, -2, -2.5],
  Bright: [-2, -1.5, -1, 0, 0.5, 1.5, 2.5, 3, 3.5, 3.5],
  Vocal: [-1, -0.5, 1, 2.5, 3, 2.5, 1, -0.5, -1.5, -2],
  Rock: [4, 3, 1.5, -0.5, -1.5, -0.5, 1.5, 2.5, 3, 3],
  Jazz: [2.5, 1.5, 0.5, 1.5, 2, 1.5, 0, -0.5, 0.5, 1.5],
  Classical: [3, 2, 1, 0.5, -0.5, -0.5, 1, 1.5, 2, 2.5],
  Electronic: [4, 3.5, 1.5, 0, -1, 0.5, 1, 1.5, 2.5, 3],
  Bass: [6, 5, 3, 1, 0, 0, 0, 0, 0, 0],
};

/**
 * The preset a gain set matches exactly, or `"Custom"`. Used when the inspector mounts: the
 * engine is the truth, so a restored Warm curve must open as "Warm", never as "Flat".
 */
export function presetNameFor(gains: readonly number[]): string {
  if (gains.length !== EQ_BAND_COUNT) return "Custom";
  for (const [name, preset] of Object.entries(EQ_PRESETS)) {
    if (preset.length === gains.length && preset.every((gain, band) => gain === gains[band])) {
      return name;
    }
  }
  return "Custom";
}
