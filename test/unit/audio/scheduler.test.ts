/**
 * Pure handoff / queue planners.
 * No Web Audio, no clock: every assertion is a number a reviewer can check by hand.
 */
import { describe, expect, it } from "vitest";
import {
  DEGRADE_MIN_FADE_MS,
  LOAD_RETRY_MS,
  MAX_CONSECUTIVE_LOAD_FAILURES,
  MAX_CROSSFADE_MS,
  PRELOAD_LEAD_EXTRA_MS,
  PREV_RESTART_MS,
  SEAM_MASK_MS,
  planAdvance,
  planHandoff,
  planPrev,
  reshuffleOrder,
  shuffleOrder,
  type AdvanceInput,
} from "../../../src/renderer/audio/scheduler";

describe("planHandoff", () => {
  it("starts a 5 s crossfade 5 s before the end and preloads 1.5 s before that", () => {
    const plan = planHandoff({ durationMs: 200_000, crossfadeMs: 5_000 });
    expect(plan).not.toBeNull();
    expect(plan?.fadeMs).toBe(5_000);
    // Handoff proven at t = remaining - 5 s (the milestone's phrasing).
    expect(plan?.fadeStartMs).toBe(200_000 - 5_000);
    expect(plan?.preloadAtMs).toBe(200_000 - 5_000 - PRELOAD_LEAD_EXTRA_MS);
    expect(plan?.maskedSeam).toBe(false);
  });

  it("keeps the masked seam inside the listen-test's 180-250 ms window", () => {
    expect(SEAM_MASK_MS).toBeGreaterThanOrEqual(180);
    expect(SEAM_MASK_MS).toBeLessThanOrEqual(250);
  });

  it("maps crossfade 0 to the 180 ms masked seam in masked mode", () => {
    const plan = planHandoff({ durationMs: 20_000, crossfadeMs: 0, maskedSeam: true });
    expect(plan?.fadeMs).toBe(SEAM_MASK_MS);
    expect(plan?.maskedSeam).toBe(true);
    expect(plan?.fadeStartMs).toBe(20_000 - SEAM_MASK_MS);
  });

  it("leaves crossfade 0 as a true zero-length handoff for a sample-accurate backend", () => {
    const plan = planHandoff({ durationMs: 20_000, crossfadeMs: 0, maskedSeam: false });
    expect(plan?.fadeMs).toBe(0);
    expect(plan?.maskedSeam).toBe(false);
    expect(plan?.fadeStartMs).toBe(20_000);
    expect(plan?.preloadAtMs).toBe(20_000 - PRELOAD_LEAD_EXTRA_MS);
  });

  it("clamps the requested crossfade to [0, 12000] ms", () => {
    expect(planHandoff({ durationMs: 600_000, crossfadeMs: 99_000 })?.fadeMs).toBe(MAX_CROSSFADE_MS);
    expect(planHandoff({ durationMs: 600_000, crossfadeMs: -500 })?.fadeMs).toBe(SEAM_MASK_MS);
    expect(planHandoff({ durationMs: 600_000, crossfadeMs: Number.NaN })?.fadeMs).toBe(SEAM_MASK_MS);
  });

  it("never fades more than a third of the track", () => {
    // 6 s track: duration/3 = 2000 ms wins over the requested 12000.
    const plan = planHandoff({ durationMs: 6_000, crossfadeMs: 12_000 });
    expect(plan?.fadeMs).toBe(2_000);
    expect(plan?.fadeStartMs).toBe(4_000);
    expect(plan?.preloadAtMs).toBe(2_500);
    // A masked seam on a very short track is shortened too, but still marked as a seam.
    const tiny = planHandoff({ durationMs: 300, crossfadeMs: 0 });
    expect(tiny?.fadeMs).toBe(100);
    expect(tiny?.maskedSeam).toBe(true);
  });

  it("floors every timestamp at 0 and drops the plan when there is no next track", () => {
    expect(planHandoff({ durationMs: 1_000, crossfadeMs: 12_000 })).toMatchObject({
      fadeMs: 333,
      fadeStartMs: 667,
      preloadAtMs: 0,
    });
    expect(planHandoff({ durationMs: 20_000, crossfadeMs: 5_000, hasNext: false })).toBeNull();
    expect(planHandoff({ durationMs: 0, crossfadeMs: 0 })).toMatchObject({
      fadeMs: 0,
      preloadAtMs: 0,
      fadeStartMs: 0,
    });
  });
});

const advance = (input: Partial<AdvanceInput> & Pick<AdvanceInput, "cause">): AdvanceInput => ({
  repeat: "off",
  shuffle: false,
  cursor: 0,
  orderLength: 3,
  ...input,
});

describe("planAdvance truth table (§5.5)", () => {
  it("repeat off, sequential: advances, stops at the natural end, manual no-op at the end", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 0 }))).toEqual({ kind: "advance", cursor: 1 });
    expect(planAdvance(advance({ cause: "ended", cursor: 2 }))).toEqual({ kind: "stop", status: "ended" });
    expect(planAdvance(advance({ cause: "manual", cursor: 2 }))).toEqual({ kind: "none" });
  });

  it("repeat off, shuffle: same stop rules as sequential at the end", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 2, shuffle: true }))).toEqual({
      kind: "stop",
      status: "ended",
    });
    expect(planAdvance(advance({ cause: "manual", cursor: 2, shuffle: true }))).toEqual({ kind: "none" });
    expect(planAdvance(advance({ cause: "ended", cursor: 0, shuffle: true }))).toEqual({
      kind: "advance",
      cursor: 1,
    });
  });

  it("repeat all, sequential: wraps on ended and on manual next", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 2, repeat: "all" }))).toEqual({
      kind: "advance",
      cursor: 0,
    });
    expect(planAdvance(advance({ cause: "manual", cursor: 2, repeat: "all" }))).toEqual({
      kind: "advance",
      cursor: 0,
    });
  });

  it("repeat all, shuffle: asks for a new permutation excluding the finished track", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 2, repeat: "all", shuffle: true }))).toEqual({
      kind: "reshuffle",
      excludeOrderIndex: 2,
    });
    // A one-track queue cannot reshuffle to anything else: wrap instead of losing the track.
    expect(planAdvance(advance({ cause: "ended", cursor: 0, repeat: "all", shuffle: true, orderLength: 1 }))).toEqual({
      kind: "advance",
      cursor: 0,
    });
  });

  it("repeat one: replays on a natural end, but a manual/error skip still moves on", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 1, repeat: "one" }))).toEqual({
      kind: "replay",
      cursor: 1,
    });
    expect(planAdvance(advance({ cause: "ended", cursor: 1, repeat: "one", shuffle: true }))).toEqual({
      kind: "replay",
      cursor: 1,
    });
    expect(planAdvance(advance({ cause: "manual", cursor: 1, repeat: "one" }))).toEqual({
      kind: "advance",
      cursor: 2,
    });
    expect(planAdvance(advance({ cause: "error", cursor: 0, repeat: "one" }))).toEqual({
      kind: "advance",
      cursor: 1,
    });
    // Nothing to advance to and not repeat-all: an error skip must not replay the bad track.
    expect(planAdvance(advance({ cause: "error", cursor: 2, repeat: "one" }))).toEqual({ kind: "none" });
  });

  it("clamps bad cursors and treats an empty order as nothing to do", () => {
    expect(planAdvance(advance({ cause: "ended", cursor: 99 }))).toEqual({ kind: "stop", status: "ended" });
    expect(planAdvance(advance({ cause: "ended", cursor: -4 }))).toEqual({ kind: "advance", cursor: 1 });
    expect(planAdvance(advance({ cause: "ended", orderLength: 0 }))).toEqual({ kind: "none" });
  });
});

describe("planPrev (§5.5)", () => {
  it("restarts the track after 3 s", () => {
    expect(planPrev({ positionMs: PREV_RESTART_MS + 1, cursor: 2, orderLength: 4, history: [0, 1] })).toEqual({
      kind: "restart",
      cursor: 2,
    });
  });

  it("pops history within 3 s", () => {
    expect(planPrev({ positionMs: 1_000, cursor: 2, orderLength: 4, history: [0, 1] })).toEqual({
      kind: "history",
      cursor: 1,
    });
  });

  it("falls back to the previous order entry, clamped, and restarts at the first", () => {
    expect(planPrev({ positionMs: 1_000, cursor: 2, orderLength: 4, history: [] })).toEqual({
      kind: "previous",
      cursor: 1,
    });
    expect(planPrev({ positionMs: 1_000, cursor: 0, orderLength: 4, history: [] })).toEqual({
      kind: "restart",
      cursor: 0,
    });
    expect(planPrev({ positionMs: 1_000, cursor: 0, orderLength: 0, history: [] })).toEqual({ kind: "none" });
  });
});

describe("shuffle order (§5.5)", () => {
  it("puts the clicked track first and permutes the rest deterministically", () => {
    const order = shuffleOrder(3, 6, 42);
    expect(order[0]).toBe(3);
    expect([...order].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(shuffleOrder(3, 6, 42)).toEqual(order);
  });

  it("yields a permutation for every seed and never starts with the clicked track elsewhere", () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const order = shuffleOrder(0, 5, seed);
      expect(order).toHaveLength(5);
      expect(new Set(order).size).toBe(5);
      expect(order[0]).toBe(0);
    }
    const seeds = new Set(Array.from({ length: 20 }, (_, seed) => shuffleOrder(0, 8, seed).join(",")));
    expect(seeds.size).toBeGreaterThan(1);
  });

  it("reshuffles repeat-all without repeating the track just played", () => {
    const order = [5, 2, 9, 1];
    const next = reshuffleOrder(order, 1, 7);
    expect(next).toHaveLength(3);
    expect(next).not.toContain(2);
    expect([...next].sort((a, b) => a - b)).toEqual([1, 5, 9]);
    expect(reshuffleOrder(order, 1, 7)).toEqual(next);
    expect(reshuffleOrder([5], 0, 7)).toEqual([]);
  });
});

describe("timing constants trace to the architecture", () => {
  it("keeps the documented cadences", () => {
    expect(SEAM_MASK_MS).toBe(180);
    expect(PRELOAD_LEAD_EXTRA_MS).toBe(1500);
    expect(LOAD_RETRY_MS).toBe(500);
    expect(DEGRADE_MIN_FADE_MS).toBe(60);
    expect(MAX_CONSECUTIVE_LOAD_FAILURES).toBe(5);
    expect(PREV_RESTART_MS).toBe(3000);
  });
});
