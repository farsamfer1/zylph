/**
 * Pure playback planning. No Web Audio, no clocks,
 * no I/O: the engine feeds it numbers and asks the backend to do what it says.
 *
 * Two planners:
 *  - `planHandoff` — when to preload the standby deck and when the equal-power fade starts
 *    (`fadeStartMs = duration - fadeMs`, `preloadAtMs = duration - fadeMs - 1500`);
 *  - `planAdvance` / `planPrev` — the queue truth table for repeat x shuffle x cause.
 *
 * Shuffle is deterministic for a given seed (seeded Fisher–Yates), so a unit test can assert
 * the exact permutation and the engine can reproduce a session.
 */
import type { RepeatMode } from "./types";

/** §5.4: preload the standby this far before the fade starts (ms). */
export const PRELOAD_LEAD_EXTRA_MS = 1500;
/** §5.4: `crossfadeMs = 0` means a masked seam, not a hard cut. */
export const SEAM_MASK_MS = 180;
export const MAX_CROSSFADE_MS = 12000;
/** §5.4: a preload failure is retried on this cadence while the active deck keeps playing. */
export const LOAD_RETRY_MS = 500;
/** §5.4 degrade path: retry cadence once the fade should have started. */
export const DEGRADE_RETRY_MS = 250;
/** §5.4: with less than this remaining, never start a fade (too short to mask). */
export const DEGRADE_MIN_FADE_MS = 60;
/** §5.4/§5.9: stop auto-advance after this many consecutive load failures. */
export const MAX_CONSECUTIVE_LOAD_FAILURES = 5;
/** §5.9: a corrupt track is skipped after this delay when a next track exists. */
export const AUTO_SKIP_DELAY_MS = 600;
/** §5.5: pressing prev after this position restarts the track instead of going back. */
export const PREV_RESTART_MS = 3000;
/** Engine tick cadence used by the renderer's player wiring (position/snapshot updates). */
export const PLAYING_TICK_MS = 250;
/** §7: snapshots are throttled to this cadence while playing. */
export const SNAPSHOT_INTERVAL_MS = 250;

// ---------------------------------------------------------------------------
// Handoff planner (§5.3/§5.4)
// ---------------------------------------------------------------------------

export interface HandoffInput {
  durationMs: number;
  crossfadeMs: number;
  /** False when the queue has no next track: the plan is dropped entirely (§5.3). */
  hasNext?: boolean;
  /**
   * `'masked'` (Web Audio decks) maps `crossfadeMs = 0` to a 180 ms equal-power overlap;
   * `'sample-accurate'` (future ffmpeg-PCM backend) leaves 0 as a true zero-length handoff.
   */
  maskedSeam?: boolean;
}

export interface HandoffPlan {
  fadeMs: number;
  preloadAtMs: number;
  fadeStartMs: number;
  maskedSeam: boolean;
}

/**
 * `fadeMs` is the requested crossfade clamped to [0, 12000]; 0 becomes `SEAM_MASK_MS` in
 * masked mode; the fade never exceeds `durationMs / 3`; preload and fade-start timestamps
 * are floored at 0. Returns null when there is no next track.
 */
export function planHandoff(input: HandoffInput): HandoffPlan | null {
  if (input.hasNext === false) return null;
  const durationMs = finiteOr(input.durationMs, 0);
  const masked = input.maskedSeam ?? true;
  const requested = clamp(finiteOr(input.crossfadeMs, 0), 0, MAX_CROSSFADE_MS);

  let fadeMs = requested;
  let maskedSeam = false;
  if (fadeMs === 0) {
    if (masked) {
      fadeMs = SEAM_MASK_MS;
      maskedSeam = true;
    }
  }
  // §5.3: never fade more than a third of the track; floor so a fade is a whole ms.
  fadeMs = Math.min(fadeMs, Math.max(0, Math.floor(durationMs / 3)));

  return {
    fadeMs,
    preloadAtMs: Math.max(0, durationMs - fadeMs - PRELOAD_LEAD_EXTRA_MS),
    fadeStartMs: Math.max(0, durationMs - fadeMs),
    maskedSeam,
  };
}

// ---------------------------------------------------------------------------
// Queue truth table (§5.5)
// ---------------------------------------------------------------------------

export type AdvanceCause = "ended" | "manual" | "error";

export interface AdvanceInput {
  cause: AdvanceCause;
  repeat: RepeatMode;
  shuffle: boolean;
  /** Current position in `order` (0-based). */
  cursor: number;
  orderLength: number;
}

export type AdvancePlan =
  /** Play `order[cursor]` again from 0:00 (repeat one on natural end; never self-crossfades). */
  | { kind: "replay"; cursor: number }
  /** Move to `order[cursor]` (next track, or wrap to the first one under repeat all). */
  | { kind: "advance"; cursor: number }
  /** Repeat all + shuffle: build a fresh permutation excluding the just-finished track. */
  | { kind: "reshuffle"; excludeOrderIndex: number }
  /** Natural end with nothing to advance to: transport goes to `ended`. */
  | { kind: "stop"; status: "ended" }
  /** Manual/error advance with nowhere to go: no-op (`accepted: false`). */
  | { kind: "none" };

/**
 * Truth table (`manual` = next button / MediaSession / command; `error` = skip a failed
 * track, which advances like a manual skip and never replays a broken file):
 *
 * repeat | shuffle | natural end past last      | manual past last      | manual before first
 * off    | off     | stop, last track at 0:00    | no-op                 | no-op
 * off    | on      | stop                        | no-op                 | pop history
 * all    | off     | wrap to order[0]            | wrap to order[0]      | wrap to last
 * all    | on      | new permutation, cursor 0   | same                  | pop history
 * one    | any     | replay current              | advance normally      | pop history / restart
 */
export function planAdvance(input: AdvanceInput): AdvancePlan {
  const { cause, repeat, shuffle } = input;
  const orderLength = Math.max(0, Math.floor(finiteOr(input.orderLength, 0)));
  if (orderLength === 0) return { kind: "none" };
  const cursor = clamp(Math.floor(finiteOr(input.cursor, 0)), 0, orderLength - 1);
  const atLast = cursor >= orderLength - 1;

  // Repeat one only overrides the *natural* end of a track; a failed track must be skipped.
  if (repeat === "one" && cause === "ended") return { kind: "replay", cursor };

  if (!atLast) return { kind: "advance", cursor: cursor + 1 };

  if (repeat === "all") {
    if (shuffle) {
      if (orderLength < 2) return { kind: "advance", cursor: 0 };
      return { kind: "reshuffle", excludeOrderIndex: cursor };
    }
    return { kind: "advance", cursor: 0 };
  }

  // repeat off (or repeat one with a manual/error advance and nowhere to go).
  if (cause === "ended") return { kind: "stop", status: "ended" };
  return { kind: "none" };
}

export type PrevPlan =
  | { kind: "restart"; cursor: number }
  | { kind: "history"; cursor: number }
  | { kind: "previous"; cursor: number }
  | { kind: "none" };

export interface PrevInput {
  positionMs: number;
  cursor: number;
  orderLength: number;
  /** Order positions already played, oldest first. */
  history: readonly number[];
}

/**
 * Prev policy (§5.5): after 3 s, restart the current track; within 3 s, pop the history
 * (the caller mutates it — the newest entry is the current track, so the engine drops it
 * before stepping back); with no history fall back to the previous order entry, clamped.
 */
export function planPrev(input: PrevInput): PrevPlan {
  const orderLength = Math.max(0, Math.floor(finiteOr(input.orderLength, 0)));
  if (orderLength === 0) return { kind: "none" };
  const cursor = clamp(Math.floor(finiteOr(input.cursor, 0)), 0, orderLength - 1);
  if (finiteOr(input.positionMs, 0) > PREV_RESTART_MS) return { kind: "restart", cursor };
  const lastHistory = input.history.at(-1);
  if (lastHistory !== undefined) {
    return { kind: "history", cursor: clamp(Math.floor(lastHistory), 0, orderLength - 1) };
  }
  const previous = Math.max(0, cursor - 1);
  if (previous === cursor) return { kind: "restart", cursor };
  return { kind: "previous", cursor: previous };
}

// ---------------------------------------------------------------------------
// Shuffle order (§5.5)
// ---------------------------------------------------------------------------

/**
 * `order = [startIndex, ...fisherYates(others, seed)]`: the first track is always the one the
 * user clicked, the rest are a deterministic permutation of the remaining order positions.
 */
export function shuffleOrder(startIndex: number, count: number, seed: number): number[] {
  const total = Math.max(0, Math.floor(count));
  if (total === 0) return [];
  const first = clamp(Math.floor(finiteOr(startIndex, 0)), 0, total - 1);
  const rest: number[] = [];
  for (let index = 0; index < total; index += 1) if (index !== first) rest.push(index);
  fisherYates(rest, seed);
  return [first, ...rest];
}

/**
 * Repeat-all + shuffle at the end of a pass: a new permutation of the current order
 * *excluding the track just played* (§5.5 "new permutation excluding current, cursor 0").
 * Returns `[]` when there is nothing else to play; the engine then falls back to a replay.
 */
export function reshuffleOrder(order: readonly number[], excludeOrderIndex: number, seed: number): number[] {
  const candidates = order.filter((_, position) => position !== excludeOrderIndex);
  fisherYates(candidates, seed);
  return candidates;
}

/** mulberry32: tiny, fast, deterministic PRNG (no Math.random, no crypto, replayable). */
export function createSeededRandom(seed: number): () => number {
  let state = (Math.floor(finiteOr(seed, 0)) ^ 0x9e3779b9) >>> 0;
  return function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function fisherYates(values: number[], seed: number): void {
  const random = createSeededRandom(seed);
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const value = values[index] as number;
    values[index] = values[swap] as number;
    values[swap] = value;
  }
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
