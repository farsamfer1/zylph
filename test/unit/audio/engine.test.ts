/**
 * Engine unit tests with an injected fake backend and a fake clock (§10 "Engine unit").
 *
 * No Web Audio, no real timers, no Electron: the handoff timeline is asserted entry by
 * entry (`preload at remaining-fade-1500`, `fade at remaining-fade`, cursor advance at
 * fade start), and every failure path is driven through the backend callbacks.
 */
import { describe, expect, it } from "vitest";
import { PlaybackEngine, type PlaybackEngineDeps } from "../../../src/renderer/audio/engine";
import { backendError } from "../../../src/renderer/audio/errors";
import { attachPlayerEngine, detachPlayerEngine, usePlayerStore } from "../../../src/renderer/stores/playerStore";
import type { Track } from "../../../src/shared/types/track";
import type {
  BackendCapabilities,
  BackendErrorCode,
  BackendInitOptions,
  BackendTrack,
  DeckSlot,
  PlaybackBackend,
  PlayerSnapshot,
  QueueItem,
  ReplayGainMode,
} from "../../../src/renderer/audio/types";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

class FakeClock {
  t = 0;
  readonly now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

interface CrossfadeCall {
  from: DeckSlot;
  to: DeckSlot;
  durationMs: number;
  at: number;
}

class FakeBackend implements PlaybackBackend {
  capabilities: BackendCapabilities = {
    kind: "webaudio-decks",
    gapless: "masked",
    analyser: true,
    sinkSwitchable: false,
  };

  initOptions: BackendInitOptions | null = null;
  disposed = false;
  readonly loads: Array<{ slot: DeckSlot; trackId: number; at: number }> = [];
  readonly plays: Array<{ slot: DeckSlot; at: number }> = [];
  readonly pauses: DeckSlot[] = [];
  readonly seeks: Array<{ slot: DeckSlot; positionMs: number }> = [];
  readonly crossfades: CrossfadeCall[] = [];
  readonly volumes: Array<{ volume: number; muted: boolean }> = [];
  readonly gains: Array<{ slot: DeckSlot; gain: number }> = [];
  readonly eqCalls: Array<{ enabled: boolean; gains: number[] }> = [];
  replayGainMode: ReplayGainMode | "unset" = "unset";

  /** Tracks whose load never settles until `releaseLoads()` is called. */
  gatedLoads = false;
  private readonly gates: Array<() => void> = [];
  private readonly loadFailures = new Map<number, BackendErrorCode>();
  resumeFailures = 0;

  private readonly loaded: Record<DeckSlot, BackendTrack | null> = { A: null, B: null };
  private readonly playing: Record<DeckSlot, boolean> = { A: false, B: false };
  private readonly positions: Record<DeckSlot, number> = { A: 0, B: 0 };
  private readonly anchors: Record<DeckSlot, { time: number; position: number }> = {
    A: { time: 0, position: 0 },
    B: { time: 0, position: 0 },
  };

  constructor(private readonly clock: FakeClock) {}

  init(options: BackendInitOptions): Promise<void> {
    this.initOptions = options;
    return Promise.resolve();
  }

  async load(slot: DeckSlot, track: BackendTrack): Promise<void> {
    this.loads.push({ slot, trackId: track.trackId, at: this.clock.now() });
    if (this.gatedLoads) {
      await new Promise<void>((resolve) => this.gates.push(resolve));
    }
    const failure = this.loadFailures.get(track.trackId);
    if (failure !== undefined) throw backendError(failure, `fake load failure for ${track.trackId}`);
    this.loaded[slot] = track;
    this.positions[slot] = 0;
    this.playing[slot] = false;
    this.anchors[slot] = { time: this.clock.now(), position: 0 };
  }

  play(slot: DeckSlot): Promise<void> {
    if (this.loaded[slot] === null) return Promise.reject(backendError("LOAD_FAILED", "no track loaded"));
    this.plays.push({ slot, at: this.clock.now() });
    // Park the marker where the deck actually is *before* the deck starts counting.
    this.sync(slot);
    const startPosition = this.positions[slot];
    this.playing[slot] = true;
    this.anchors[slot] = { time: this.clock.now(), position: startPosition };
    return Promise.resolve();
  }

  pause(slot: DeckSlot): void {
    this.pauses.push(slot);
    this.sync(slot);
    this.playing[slot] = false;
  }

  seek(slot: DeckSlot, positionMs: number): void {
    this.seeks.push({ slot, positionMs });
    this.positions[slot] = positionMs;
    this.anchors[slot] = { time: this.clock.now(), position: positionMs };
  }

  position(slot: DeckSlot): number {
    this.sync(slot);
    return this.positions[slot];
  }

  duration(slot: DeckSlot): number {
    return this.loaded[slot]?.durationMs ?? 0;
  }

  setGain(slot: DeckSlot, gain: number): void {
    this.gains.push({ slot, gain });
  }

  crossfade(from: DeckSlot, to: DeckSlot, durationMs: number): void {
    this.crossfades.push({ from, to, durationMs, at: this.clock.now() });
  }

  setVolume(volume: number, muted: boolean): void {
    this.volumes.push({ volume, muted });
  }

  setReplayGain(mode: ReplayGainMode): void {
    this.replayGainMode = mode;
  }

  setEq(enabled: boolean, gains: number[]): void {
    this.eqCalls.push({ enabled, gains: [...gains] });
  }

  readAnalyser(): Uint8Array | null {
    return null;
  }

  setSink(): Promise<void> {
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    return Promise.resolve();
  }

  resume(): Promise<void> {
    if (this.resumeFailures > 0) {
      this.resumeFailures -= 1;
      return Promise.reject(backendError("CONTEXT_SUSPENDED", "fake resume failure"));
    }
    return Promise.resolve();
  }

  dispose(): Promise<void> {
    this.disposed = true;
    return Promise.resolve();
  }

  // --- test controls ------------------------------------------------------
  failLoad(trackId: number, code: BackendErrorCode = "LOAD_FAILED"): void {
    this.loadFailures.set(trackId, code);
  }

  releaseLoads(): void {
    this.gatedLoads = false;
    for (const release of this.gates.splice(0)) release();
  }

  loadedTrack(slot: DeckSlot): BackendTrack | null {
    return this.loaded[slot];
  }

  isPlaying(slot: DeckSlot): boolean {
    return this.playing[slot];
  }

  emitEnded(slot: DeckSlot): void {
    this.playing[slot] = false;
    this.initOptions?.onSlotEnded(slot);
  }

  emitError(slot: DeckSlot, code: BackendErrorCode): void {
    this.initOptions?.onSlotError(slot, code, `fake ${code}`);
  }

  private sync(slot: DeckSlot): void {
    if (!this.playing[slot]) return;
    const anchor = this.anchors[slot];
    this.positions[slot] = anchor.position + (this.clock.now() - anchor.time);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let nextTrackId = 1;

function queueItem(overrides: Partial<QueueItem> = {}): QueueItem {
  const trackId = overrides.trackId ?? nextTrackId++;
  return {
    trackId,
    title: `Track ${trackId}`,
    artistName: "Artist",
    albumTitle: "Album",
    durationMs: 10_000,
    artId: null,
    gainTrackDb: null,
    gainAlbumDb: null,
    codec: "wav",
    missing: false,
    ...overrides,
  };
}

interface Harness {
  clock: FakeClock;
  backend: FakeBackend;
  engine: PlaybackEngine;
  snapshots: PlayerSnapshot[];
  missing: number[];
  createBackendCalls: number;
  backends: FakeBackend[];
}

function createHarness(settings?: PlaybackEngineDeps["settings"]): Harness {
  const clock = new FakeClock();
  const backends: FakeBackend[] = [];
  const missing: number[] = [];
  const snapshots: PlayerSnapshot[] = [];
  const harness: Harness = {
    clock,
    backend: null as unknown as FakeBackend,
    engine: null as unknown as PlaybackEngine,
    snapshots,
    missing,
    createBackendCalls: 0,
    backends,
  };
  harness.engine = new PlaybackEngine({
    createBackend: () => {
      harness.createBackendCalls += 1;
      const backend = new FakeBackend(clock);
      backends.push(backend);
      if (backends.length === 1) harness.backend = backend;
      return backend;
    },
    now: clock.now,
    seed: () => 7,
    settings,
    onTrackMissing: (trackId) => missing.push(trackId),
  });
  harness.engine.subscribe((snapshot) => snapshots.push(snapshot));
  return harness;
}

async function flushAsync(): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function loaded(h: Harness, items: QueueItem[], startIndex = 0): Promise<void> {
  await h.engine.init();
  await h.engine.loadQueue(items, startIndex, "queue");
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("loading and transport", () => {
  it("loads the first queue item into deck A and publishes a playing snapshot", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    expect(h.backend.loadedTrack("A")?.trackId).toBe(1);
    expect(h.backend.isPlaying("A")).toBe(true);
    expect(h.engine.getSnapshot()).toMatchObject({
      status: "playing",
      trackId: 1,
      title: "Track 1",
      positionMs: 0,
      shuffle: false,
      repeat: "off",
    });
    expect(h.engine.getQueue()).toMatchObject({ cursor: 0, order: [0, 1], history: [0] });
    expect(h.snapshots.at(-1)?.status).toBe("playing");
  });

  it("pauses, resumes and keeps the position across ticks", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 })]);
    h.clock.advance(2_000);
    h.engine.pause();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "paused", positionMs: 2_000 });
    h.clock.advance(5_000);
    await h.engine.tick();
    expect(h.engine.getSnapshot().positionMs).toBe(2_000);
    await h.engine.play();
    expect(h.engine.getSnapshot().status).toBe("playing");
  });

  it("never attributes the outgoing deck's position to a track that is still loading", async () => {
    const h = createHarness();
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
    ]);
    h.clock.advance(3_000);
    await h.engine.tick();
    expect(h.engine.getSnapshot().positionMs).toBe(3_000);

    h.backend.gatedLoads = true;
    const advance = h.engine.next();
    await flushAsync();
    // Deck A still holds track 1 at 3 s while track 2 loads. Publishing that position against
    // track 2 made the progress bar jump to a leftover time and correct itself a moment later.
    expect(h.backend.loadedTrack("A")?.trackId).toBe(1);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "loading", trackId: 2, positionMs: 0 });

    h.backend.releaseLoads();
    await advance;
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2, positionMs: 0 });
  });

  it("clamps seeks to the track duration and re-anchors the handoff", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    h.engine.seek(99_000);
    expect(h.backend.seeks.at(-1)).toEqual({ slot: "A", positionMs: 10_000 });
    h.engine.seek(7_000);
    await h.engine.tick();
    // 7000 >= fadeStart (6000): the fade must start immediately after a forward seek.
    expect(h.backend.crossfades).toHaveLength(1);
    expect(h.engine.getSnapshot().trackId).toBe(2);
  });
});

describe("deck handoff timeline (§5.4)", () => {
  it("preloads at remaining-fade-1500ms and crossfades at remaining-fade", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
    ]);
    expect(h.engine.getHandoffPlan()).toMatchObject({
      fadeMs: 4_000,
      fadeStartMs: 26_000,
      preloadAtMs: 24_500,
      maskedSeam: false,
    });

    h.clock.advance(24_499);
    await h.engine.tick();
    expect(h.backend.loadedTrack("B")).toBeNull();

    h.clock.advance(1); // t = 24500
    await h.engine.tick();
    expect(h.backend.loadedTrack("B")?.trackId).toBe(2);
    expect(h.engine.getQueue().cursor).toBe(0); // cursor still on track 1

    h.clock.advance(1_499); // t = 25999
    await h.engine.tick();
    expect(h.backend.crossfades).toHaveLength(0);
    expect(h.engine.getSnapshot().trackId).toBe(1);

    h.clock.advance(1); // t = 26000, exactly fadeStart
    await h.engine.tick();
    expect(h.backend.crossfades).toEqual([{ from: "A", to: "B", durationMs: 4_000, at: 26_000 }]);
    expect(h.backend.isPlaying("B")).toBe(true);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2, positionMs: 0 });
    // Cursor advances NOW (at fade start), so UI/snapshot agree with the overlap.
    expect(h.engine.getQueue().cursor).toBe(1);
    expect(h.engine.getQueue().history).toEqual([0, 1]);

    h.clock.advance(4_000); // t = 30000, fade complete
    await h.engine.tick();
    expect(h.backend.isPlaying("A")).toBe(false);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2 });
  });

  it("ignores an ended event from the outgoing deck during a fade", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
    ]);
    h.clock.advance(26_000);
    await h.engine.tick();
    expect(h.engine.getSnapshot().trackId).toBe(2);
    h.clock.advance(500);
    h.backend.emitEnded("A"); // stale: A already handed over
    await flushAsync();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2 });
    expect(h.backend.crossfades).toHaveLength(1);
  });

  it("uses a 180 ms equal-power seam for crossfade 0 in masked mode", async () => {
    const h = createHarness({ crossfadeMs: 0 });
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    expect(h.engine.getHandoffPlan()).toMatchObject({ fadeMs: 180, maskedSeam: true, fadeStartMs: 9_820 });
  });

  it("branches on gapless=sample-accurate: crossfade 0 stays a zero-length handoff", async () => {
    const h = createHarness({ crossfadeMs: 0 });
    (h.backend.capabilities as { gapless: "masked" | "sample-accurate" }).gapless = "sample-accurate";
    await h.engine.init();
    await h.engine.loadQueue([queueItem({ trackId: 1 }), queueItem({ trackId: 2 })], 0, "queue");
    expect(h.engine.getHandoffPlan()).toMatchObject({ fadeMs: 0, maskedSeam: false, fadeStartMs: 10_000 });
  });
});

describe("queue laws and repeat/shuffle (§5.5)", () => {
  it("repeat one replays on ended without self-crossfading", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    await loaded(h, [queueItem({ trackId: 1 })]);
    h.engine.setRepeat("one");
    expect(h.engine.getHandoffPlan()).toBeNull();
    h.clock.advance(1_000);
    h.backend.emitEnded("A");
    await flushAsync();
    expect(h.backend.crossfades).toHaveLength(0);
    expect(h.backend.seeks.at(-1)).toEqual({ slot: "A", positionMs: 0 });
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 1 });
    // The fake deck pauses at its end exactly like a real <audio>; the engine must resume it,
    // not just seek it (the bug that made repeat-one look dead on real devices).
    expect(h.backend.plays.filter((play) => play.slot === "A")).toHaveLength(2);
    h.clock.advance(500);
    expect(h.engine.getSnapshot().positionMs).toBeGreaterThan(400);
  });

  it("restarts from the top with one click after a track ends and playback stopped", async () => {
    const h = createHarness({ crossfadeMs: 0 });
    await loaded(h, [queueItem({ trackId: 1, durationMs: 10_000 })]);
    h.clock.advance(1_000);
    h.backend.emitEnded("A");
    await flushAsync();
    expect(h.engine.getSnapshot().status).toBe("ended");
    await h.engine.play();
    await flushAsync();
    expect(h.backend.seeks.at(-1)).toEqual({ slot: "A", positionMs: 0 });
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", positionMs: 0 });
    h.clock.advance(500);
    expect(h.engine.getSnapshot().positionMs).toBeGreaterThan(400);
  });

  it("repeat all wraps at the last track", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
    ]);
    h.engine.setRepeat("all");
    h.clock.advance(26_000);
    await h.engine.tick();
    expect(h.engine.getSnapshot().trackId).toBe(2); // crossfaded to track 2
    h.backend.emitEnded("A"); // stale during fade
    h.clock.advance(4_000);
    await h.engine.tick(); // fade complete; now playing track 2 on B
    h.backend.emitEnded("B");
    await flushAsync();
    expect(h.engine.getSnapshot().trackId).toBe(1); // wrapped
    expect(h.engine.getQueue().cursor).toBe(0);
  });

  it("advances past a failed standby and marks the track missing", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    h.backend.failLoad(2, "FILE_MISSING");
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
      queueItem({ trackId: 3, durationMs: 30_000 }),
    ]);
    h.clock.advance(24_500);
    await h.engine.tick(); // preload attempt for track 2 fails -> skip to 3
    expect(h.missing).toEqual([2]);
    h.clock.advance(1_500);
    await h.engine.tick(); // fadeStart: load track 3, crossfade to it
    expect(h.backend.loadedTrack("B")?.trackId).toBe(3);
    expect(h.backend.crossfades).toHaveLength(1);
    expect(h.engine.getSnapshot().trackId).toBe(3);
    expect(h.engine.getQueue().cursor).toBe(2);
  });

  it("never starts a fade when the standby could not be loaded; advances at ended", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    h.backend.failLoad(2, "DECODE_FAILED");
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
    ]);
    h.clock.advance(24_500);
    await h.engine.tick();
    h.clock.advance(1_500);
    await h.engine.tick();
    expect(h.backend.crossfades).toHaveLength(0);
    expect(h.engine.getSnapshot().trackId).toBe(1);
    h.backend.emitEnded("A");
    await flushAsync();
    expect(h.engine.getSnapshot().status).toBe("ended");
    expect(h.engine.getSnapshot().positionMs).toBe(0);
  });

  it("shuffle puts the clicked item first and reshuffles repeat-all without repeating it", async () => {
    const h = createHarness();
    h.engine.setShuffle(true);
    await h.engine.init();
    await h.engine.loadQueue(
      [queueItem({ trackId: 1 }), queueItem({ trackId: 2 }), queueItem({ trackId: 3 })],
      1,
      "album",
    );
    const first = h.engine.getQueue();
    expect(first.order[0]).toBe(1);
    expect(first.cursor).toBe(0);
    expect(first.history).toEqual([0]);
    expect([...first.order].sort((a, b) => a - b)).toEqual([0, 1, 2]);

    await h.engine.jumpTo(2); // play the last order entry
    const playing = h.engine.getSnapshot();
    const finishedItemIndex = h.engine.getQueue().order[2]; // item index of the finished track
    h.engine.setRepeat("all");
    h.backend.emitEnded("A");
    await flushAsync();
    const after = h.engine.getQueue();
    expect(after.cursor).toBe(0);
    // The finished track is excluded from the front of the new pass, not dropped from the
    // queue: every track is still in the order, the finished one last (regression: the
    // truncated permutation lost one track on every repeat-all+shuffle wrap).
    expect(after.order).toHaveLength(3);
    expect([...after.order].sort((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(after.order.at(-1)).toBe(finishedItemIndex);
    expect(h.engine.getSnapshot().trackId).not.toBe(playing.trackId);
  });

  it("play() on a play-next-built queue starts the first row, not a reversed one", async () => {
    const h = createHarness();
    await h.engine.init();
    // Bulk "Play next" on an empty queue inserts each track at the front in turn, leaving
    // cursor -1 and a reversed order. play() must start order[0]'s track (regression: it
    // passed the item index where an order position was expected and started track 1).
    h.engine.playNext(queueItem({ trackId: 1 }));
    h.engine.playNext(queueItem({ trackId: 2 }));
    h.engine.playNext(queueItem({ trackId: 3 }));
    const queued = h.engine.getQueue();
    expect(queued.cursor).toBe(-1);
    const expected = queued.items[queued.order[0] as number]?.trackId;
    await h.engine.play();
    await flushAsync();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: expected });
  });

  it("manual next at the end is accepted=false with repeat off, wraps with repeat all", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    await h.engine.jumpTo(1);
    expect(await h.engine.next()).toBe(false);
    h.engine.setRepeat("all");
    expect(await h.engine.next()).toBe(true);
    expect(h.engine.getSnapshot().trackId).toBe(1);
  });

  it("prev restarts after 3 s and steps back through history within 3 s", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 }), queueItem({ trackId: 3 })]);
    await h.engine.next(); // track 2
    await h.engine.next(); // track 3
    expect(h.engine.getSnapshot().trackId).toBe(3);

    h.clock.advance(4_000);
    await h.engine.previous();
    expect(h.backend.seeks.at(-1)).toEqual({ slot: "A", positionMs: 0 });
    expect(h.engine.getSnapshot().trackId).toBe(3);

    h.clock.advance(1_000);
    await h.engine.previous(); // within 3 s -> history back to track 2
    expect(h.engine.getSnapshot().trackId).toBe(2);
    h.clock.advance(1_000);
    await h.engine.previous();
    expect(h.engine.getSnapshot().trackId).toBe(1);
  });
});

describe("queue editing (queue panel)", () => {
  it("removeCurrent stops the removed track and keeps the rest of the queue", async () => {
    const h = createHarness();
    await loaded(h, [
      queueItem({ trackId: 1, durationMs: 30_000 }),
      queueItem({ trackId: 2, durationMs: 30_000 }),
      queueItem({ trackId: 3, durationMs: 30_000 }),
    ]);
    expect(h.engine.getQueue()).toMatchObject({ cursor: 0, order: [0, 1, 2] });

    expect(h.engine.removeCurrent()).toBe(true);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "idle", trackId: null, title: null });
    expect(h.engine.getQueue()).toMatchObject({ cursor: 0, order: [0, 1] });
    expect(h.engine.getQueue().items.map((item) => item.trackId)).toEqual([2, 3]);
    expect(h.backend.isPlaying("A")).toBe(false);

    // Play starts the row the cursor now points at, not the removed track.
    await h.engine.play();
    await flushAsync();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2 });
  });

  it("removeAt on the sole queue item leaves no phantom current track", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 })]);
    expect(h.engine.removeAt(0)).toBe(true);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "idle", trackId: null });
    const plays = h.backend.plays.length;
    await h.engine.play();
    await flushAsync();
    // Play must not resurrect the removed track from the still-loaded deck.
    expect(h.backend.plays.length).toBe(plays);
    expect(h.engine.getSnapshot().trackId).toBeNull();
  });

  it("removeCurrent on an empty queue is a no-op", async () => {
    const h = createHarness();
    await h.engine.init();
    expect(h.engine.removeCurrent()).toBe(false);
    expect(h.engine.getSnapshot().status).toBe("idle");
  });

  it("clearQueue empties the queue, stops audio and keeps the shuffle law", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    h.engine.setShuffle(true);
    h.engine.clearQueue();
    expect(h.engine.getQueue()).toMatchObject({ items: [], order: [], cursor: -1, shuffle: true });
    expect(h.engine.getSnapshot()).toMatchObject({ status: "idle", trackId: null });
    expect(h.backend.isPlaying("A")).toBe(false);
  });
});

describe("playTracks missing filtering (player store)", () => {
  const track = (id: number, missing: boolean): Track => ({
    id,
    title: `Track ${id}`,
    artistId: 1,
    artistName: "Artist",
    albumId: 1,
    albumTitle: "Album",
    albumArtistName: "Artist",
    trackNo: id,
    discNo: 1,
    year: 2024,
    durationMs: 10_000,
    codec: "wav",
    bitrateKbps: null,
    sampleRate: 44_100,
    channels: 2,
    bitDepth: 16,
    isLossless: true,
    gainTrackDb: null,
    gainAlbumDb: null,
    artId: null,
    addedAt: 0,
    playCount: 0,
    lastPlayedAt: null,
    missing,
  });

  it("queues only playable tracks and starts the clicked one", async () => {
    const h = createHarness();
    attachPlayerEngine(h.engine);
    try {
      await usePlayerStore.getState().playTracks([track(1, false), track(2, true), track(3, false)], 0, "library");
      await flushAsync();
      // A whole-list play (row click passes every loaded row) must not queue the missing
      // row behind the clicked one, where it could only fail at load time.
      expect(h.engine.getQueue().items.map((item) => item.trackId)).toEqual([1, 3]);
      expect(h.engine.getSnapshot().trackId).toBe(1);
    } finally {
      detachPlayerEngine();
    }
  });
});

describe("failure matrix (§5.9)", () => {
  it("marks a missing file, shows error, then auto-skips after 600 ms when a next track exists", async () => {
    const h = createHarness();
    h.backend.failLoad(1, "FILE_MISSING");
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "error", trackId: 1 });
    expect(h.engine.getSnapshot().error?.code).toBe("FILE_MISSING");
    expect(h.missing).toEqual([1]);

    h.clock.advance(599);
    await h.engine.tick();
    expect(h.engine.getSnapshot().status).toBe("error");
    h.clock.advance(1);
    await h.engine.tick();
    await flushAsync();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 2 });
  });

  it("restoring a queue whose current file is gone does not autoplay the next track", async () => {
    const h = createHarness();
    h.backend.failLoad(1, "FILE_MISSING");
    await h.engine.init();
    await h.engine.restoreQueue([queueItem({ trackId: 1 }), queueItem({ trackId: 2 })], 0, 0);
    h.clock.advance(1_000);
    await h.engine.tick();
    await flushAsync();
    // Restore is user-gated ("status stays paused, user decides"): no sound may start.
    expect(h.backend.loads.map((load) => load.trackId)).toEqual([1]);
    expect(h.engine.getSnapshot().trackId).toBe(1);
    expect(h.engine.getSnapshot().status).toBe("error");
  });

  it("scattered preload failures between good tracks do not wedge the transport", async () => {
    const h = createHarness({ crossfadeMs: 4_000 });
    const items = Array.from({ length: 11 }, (_, index) => {
      const trackId = index + 1;
      if (trackId % 2 === 0) h.backend.failLoad(trackId, "FILE_MISSING");
      return queueItem({ trackId, durationMs: 30_000 });
    });
    await loaded(h, items);
    for (let step = 0; step < 800; step += 1) {
      h.clock.advance(500);
      await h.engine.tick();
    }
    await flushAsync();
    // Successful preloads/fades reset the counter, so five non-consecutive missing files
    // over the whole queue must not trip the consecutive-failure stop mid-playback.
    expect(h.engine.getSnapshot().status).not.toBe("error");
    expect(h.engine.getSnapshot().trackId).toBe(11);
  });

  it("stops auto-advancing after 5 consecutive load failures", async () => {
    const h = createHarness();
    const items = [1, 2, 3, 4, 5, 6].map((trackId) => {
      h.backend.failLoad(trackId, "LOAD_FAILED");
      return queueItem({ trackId });
    });
    await loaded(h, items);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      h.clock.advance(600);
      await h.engine.tick();
      await flushAsync();
    }
    expect(h.backend.loads).toHaveLength(5);
    expect(h.engine.getSnapshot().status).toBe("error");
    expect(h.engine.getSnapshot().error?.message).toContain("5 consecutive");
    // No further auto-skip: waiting more changes nothing.
    h.clock.advance(60_000);
    await h.engine.tick();
    expect(h.backend.loads).toHaveLength(5);
  });

  it("recovers from a suspended context by resuming, or by rebuilding the backend", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    h.clock.advance(2_000);
    h.backend.resumeFailures = 2; // two resume attempts fail -> rebuild path
    h.backend.emitError("A", "CONTEXT_SUSPENDED");
    await h.engine.recover();
    await flushAsync();
    expect(h.createBackendCalls).toBe(2);
    expect(h.backends[0]?.disposed).toBe(true);
    const rebuilt = h.backends[1] as FakeBackend;
    expect(rebuilt.loadedTrack("A")?.trackId).toBe(1);
    expect(rebuilt.position("A")).toBe(2_000);
    expect(rebuilt.isPlaying("A")).toBe(true);
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 1 });
  });

  it("pauses with a recoverable DEVICE_LOST when the rebuild itself fails", async () => {
    const clock = new FakeClock();
    let calls = 0;
    const failing: FakeBackend[] = [];
    const engine = new PlaybackEngine({
      createBackend: () => {
        calls += 1;
        const backend = new FakeBackend(clock);
        if (calls === 1) {
          backend.resumeFailures = 2;
        } else {
          // Rebuild fails at init by throwing from load on every track.
          backend.failLoad(7, "DEVICE_LOST");
        }
        failing.push(backend);
        return backend;
      },
      now: clock.now,
      seed: () => 1,
    });
    await engine.init();
    await engine.loadQueue([queueItem({ trackId: 7 })], 0, "queue");
    clock.advance(1_000);
    failing[0]?.emitError("A", "DEVICE_LOST");
    await engine.recover();
    await flushAsync();
    expect(engine.getSnapshot().status).toBe("paused");
    expect(engine.getSnapshot().error?.code).toBe("DEVICE_LOST");
    expect(engine.getSnapshot().error?.recoverable).toBe(true);
  });

  it("ignores a stale ended from the standby deck", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 })]);
    h.backend.emitEnded("B");
    await flushAsync();
    expect(h.engine.getSnapshot()).toMatchObject({ status: "playing", trackId: 1 });
  });
});

describe("transition tokens and snapshot throttling", () => {
  it("a superseded async start cannot steal the transport (stale token ignored)", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1 }), queueItem({ trackId: 2 }), queueItem({ trackId: 3 })]);
    h.backend.gatedLoads = true;
    const first = h.engine.next(); // loads track 2, blocks
    await flushAsync();
    const second = h.engine.next(); // supersedes it, loads track 3
    await flushAsync();
    h.backend.releaseLoads();
    await Promise.all([first, second]);
    await flushAsync();
    expect(h.engine.getSnapshot().trackId).toBe(3);
    expect(h.backend.isPlaying("A")).toBe(true);
    expect(h.engine.getQueue().cursor).toBe(2);
    // The superseded start must not have pushed history for track 2.
    expect(h.engine.getQueue().history).toEqual([0, 2]);
  });

  it("throttles position snapshots to one per 250 ms while playing", async () => {
    const h = createHarness();
    await loaded(h, [queueItem({ trackId: 1, durationMs: 60_000 })]);
    const baseline = h.snapshots.length;
    h.clock.advance(100);
    await h.engine.tick();
    expect(h.snapshots.length).toBe(baseline);
    h.clock.advance(100);
    await h.engine.tick();
    expect(h.snapshots.length).toBe(baseline);
    h.clock.advance(100); // t = 300 since the last publish
    await h.engine.tick();
    expect(h.snapshots.length).toBe(baseline + 1);
  });
});
