/**
 * The playback engine: the single owner of playback truth.
 *
 * Responsibilities: queue decisions, the deck handoff timeline, failure recovery and
 * snapshot publishing. It speaks only `PlaybackBackend` and contains no Web Audio code, and
 * all of its timing decisions are *position-relative* (read from the element each tick), so a
 * delayed timer can never fire a fade early. The renderer wiring calls `tick()` on a 250 ms
 * interval while the transport is active; tests call it with a fake clock.
 *
 * Deck handoff (§5.4) in one paragraph: when `planHandoff` says so, the standby deck is
 * loaded; at `fadeStartMs` (duration - fadeMs) the standby starts and the backend schedules
 * its equal-power envelope; the queue cursor advances at fade start (not at fade end), so an
 * `ended` event racing the fade is harmless, and the roles swap only when the fade completes.
 * If the standby is not ready, the active deck keeps playing and the load is retried; a fade
 * is only ever started when the standby can actually produce sound.
 */
import { trackMediaUrl } from "../../shared/media";
import type { Id } from "../../shared/types/common";
import { describeError, parseBackendErrorCode, PlaybackBackendError } from "./errors";
import { clampVolume, normalizeEqGains } from "./gainStage";
import {
  AUTO_SKIP_DELAY_MS,
  DEGRADE_MIN_FADE_MS,
  DEGRADE_RETRY_MS,
  LOAD_RETRY_MS,
  MAX_CONSECUTIVE_LOAD_FAILURES,
  SNAPSHOT_INTERVAL_MS,
  planAdvance,
  planHandoff,
  planPrev,
  reshuffleOrder,
  shuffleOrder,
  type AdvancePlan,
  type HandoffPlan,
} from "./scheduler";
import {
  DEFAULT_ENGINE_SETTINGS,
  type BackendErrorCode,
  type BackendTrack,
  type DeckSlot,
  type DispatchResult,
  type EngineSettings,
  type PlaybackBackend,
  type PlaybackStatus,
  type PlayerCommand,
  type PlayerError,
  type PlayerSnapshot,
  type PlayHistorySource,
  type QueueItem,
  type QueueState,
  type RepeatMode,
  type ReplayGainMode,
} from "./types";
import { otherSlot } from "./webaudio/curves";

/** How close to the end counts as "completed" when the seam already started the next track. */
const HANDOFF_SEAM_SLACK_MS = 1_000;

/**
 * A deck that sits at its end for two consecutive ticks without firing `ended` is advanced by
 * the watchdog. Headless/device-less audio stacks do reach this state, and parking on the last
 * frame of a track forever is not an acceptable outcome for a player.
 */
const END_WATCHDOG_SLACK_MS = 250;

export interface PlaybackEngineDeps {
  /** Injected so tests use a fake; the renderer passes `() => createWebAudioBackend()`. */
  createBackend: () => PlaybackBackend;
  /** Wall clock in ms; tests inject a fake clock. Defaults to `Date.now`. */
  now?: () => number;
  /** Shuffle/reseed entropy; tests inject a constant. Defaults to `Date.now`. */
  seed?: () => number;
  settings?: Partial<EngineSettings>;
  /** File vanished -> `library.markTrackMissing`. */
  onTrackMissing?: (trackId: Id) => void;
  /** Toast / error surface hook. */
  onPlayerError?: (error: PlayerError) => void;
  /** Mirrors `queueStore` (§7). */
  onQueueChange?: (queue: QueueState) => void;
  /** One finished play session: completed, skipped, or replaced by another queue (§4.4). */
  onPlayFinished?: (entry: {
    trackId: number;
    playedAt: number;
    msPlayed: number;
    completed: boolean;
    source: PlayHistorySource;
  }) => void;
}

type AdvanceOutcome = "started" | "noop" | "stopped";

interface FadeRuntime {
  from: DeckSlot;
  to: DeckSlot;
  endsAt: number;
}

export class PlaybackEngine {
  private readonly deps: PlaybackEngineDeps;
  private readonly now: () => number;
  private readonly seed: () => number;

  private settings: EngineSettings;
  private backend: PlaybackBackend;
  private initialised = false;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  private queue: QueueState = {
    items: [],
    order: [],
    cursor: -1,
    history: [],
    source: "queue",
    shuffle: false,
    repeat: "off",
  };

  private statusValue: PlaybackStatus = "idle";
  private errorValue: PlayerError | null = null;
  private currentItem: QueueItem | null = null;
  private activeSlot: DeckSlot = "A";
  private handoff: HandoffPlan | null = null;
  private handoffTarget: number | null = null;
  private preloaded = false;
  private preloadRetryAt = 0;
  private fade: FadeRuntime | null = null;
  private token = 0;
  private deckReady: Record<DeckSlot, boolean> = { A: false, B: false };
  private loadedTrack: Record<DeckSlot, QueueItem | null> = { A: null, B: null };
  private readonly skippedOrderPositions = new Set<number>();
  private consecutiveFailures = 0;
  private autoSkipAt: number | null = null;
  private lastPublishAt = Number.NEGATIVE_INFINITY;
  private lastPositionMs = 0;
  /** The track that is currently counting toward play history, if playback started. */
  private playSession: { trackId: number; source: PlayHistorySource } | null = null;
  /** Last position seen while watching for a missing `ended` event. */
  private watchdogPosition = -1;
  private ticking = false;
  private recovering: Promise<void> | null = null;

  private readonly snapshotListeners = new Set<(snapshot: PlayerSnapshot) => void>();
  private readonly queueListeners = new Set<(queue: QueueState) => void>();

  constructor(deps: PlaybackEngineDeps) {
    if (!deps || typeof deps.createBackend !== "function") {
      throw new TypeError("PlaybackEngine requires a createBackend factory");
    }
    this.deps = deps;
    this.now = deps.now ?? ((): number => Date.now());
    const seedSource = deps.seed ?? ((): number => Date.now());
    this.seed = (): number => Math.floor(seedSource()) >>> 0;
    this.settings = { ...DEFAULT_ENGINE_SETTINGS, ...deps.settings };
    this.settings.eqGainsDb = normalizeEqGains(this.settings.eqGainsDb);
    this.settings.volume = clampVolume(this.settings.volume);
    this.backend = deps.createBackend();
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async init(): Promise<void> {
    await this.ensureInitialised();
    this.publish(true);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.finalizePlaySession(false);
    this.disposed = true;
    this.token += 1;
    this.fade = null;
    this.handoff = null;
    this.snapshotListeners.clear();
    this.queueListeners.clear();
    try {
      await this.backend.dispose();
    } catch {
      // Disposal is best-effort: the window is going away.
    }
  }

  private async ensureInitialised(): Promise<void> {
    if (this.initialised) return;
    if (this.initPromise !== null) return this.initPromise;
    this.initPromise = (async (): Promise<void> => {
      await this.backend.init({
        replayGain: this.settings.replayGain,
        volume: this.settings.volume,
        muted: this.settings.muted,
        eqEnabled: this.settings.eqEnabled,
        eqGainsDb: this.settings.eqGainsDb,
        onSlotEnded: (slot) => this.handleSlotEnded(slot),
        onSlotError: (slot, code, message) => this.handleSlotError(slot, code, message),
      });
      this.initialised = true;
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------

  /**
   * Replaces the queue and starts playing `startIndex` (§5.5). With shuffle on, the clicked
   * item is order[0] and the rest is a seeded Fisher–Yates permutation.
   */
  async loadQueue(
    items: readonly QueueItem[],
    startIndex = 0,
    source: PlayHistorySource = "queue",
  ): Promise<void> {
    await this.replaceQueue(items, startIndex, source, {});
  }

  /**
   * Restores a persisted queue without starting playback (session restore):
   * the track is loaded and positioned, the status stays `paused`, and the user decides
   * when to play. A saved `order` is preserved so a shuffled queue comes back shuffled.
   */
  async restoreQueue(
    items: readonly QueueItem[],
    startIndex: number,
    positionMs: number,
    order?: readonly number[],
  ): Promise<void> {
    await this.replaceQueue(items, startIndex, "queue", { autoplay: false, positionMs, order });
  }

  private async replaceQueue(
    items: readonly QueueItem[],
    startIndex: number,
    source: PlayHistorySource,
    options: { autoplay?: boolean; positionMs?: number; order?: readonly number[] },
  ): Promise<void> {
    this.finalizePlaySession(false);
    await this.ensureInitialised();
    const mapped = items.map(cloneQueueItem);
    const total = mapped.length;
    const start = total === 0 ? 0 : Math.min(Math.max(0, Math.floor(startIndex)), total - 1);
    const shuffle = this.queue.shuffle;
    const savedOrder = options.order;
    const usableSavedOrder =
      savedOrder !== undefined &&
      savedOrder.length === total &&
      savedOrder.every((index) => Number.isInteger(index) && index >= 0 && index < total);
    const order = usableSavedOrder
      ? [...savedOrder]
      : shuffle
        ? shuffleOrder(start, total, this.seed())
        : mapped.map((_, index) => index);
    const cursor = total === 0 ? -1 : usableSavedOrder ? start : shuffle ? 0 : start;

    this.token += 1;
    this.abortFade();
    this.pauseBothDecks();
    this.queue = {
      items: mapped,
      order,
      cursor: total === 0 ? -1 : cursor,
      history: [],
      source,
      shuffle,
      repeat: this.queue.repeat,
    };
    this.currentItem = null;
    this.statusValue = "idle";
    this.errorValue = null;
    this.handoff = null;
    this.handoffTarget = null;
    this.preloaded = false;
    this.autoSkipAt = null;
    this.consecutiveFailures = 0;
    this.skippedOrderPositions.clear();
    this.deckReady = { A: false, B: false };
    this.loadedTrack = { A: null, B: null };
    this.publishQueue();
    this.publish(true);

    if (total === 0 || cursor < 0) return;
    await this.startTrackAt(cursor, options);
  }

  /**
   * Inserts immediately after the playing item ("Play next"). A running fade is not cancelled:
   * the refreshed handoff plan targets the new row on the following advance.
   */
  playNext(item: QueueItem): void {
    const queueItem = cloneQueueItem(item);
    this.queue.items.push(queueItem);
    const itemIndex = this.queue.items.length - 1;
    const insertAt = this.queue.cursor >= 0 ? this.queue.cursor + 1 : 0;
    this.queue.order.splice(insertAt, 0, itemIndex);
    // History stores order positions; everything from the insert point onwards moves by one.
    this.queue.history = this.queue.history.map((entry) => (entry >= insertAt ? entry + 1 : entry));
    this.publishQueue();
    this.publish(true);
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
  }

  /**
   * Removes the playing item and stops its audio (Queue panel → ✕ on the Now row, after
   * confirmation). Unlike `removeAt`, which leaves a removed playing track audible by design,
   * the queue UI's action must leave a coherent state: nothing playing, the rest of the queue
   * intact, and Play starting the next item.
   */
  removeCurrent(): boolean {
    const position = this.queue.cursor;
    if (position < 0 || position >= this.queue.order.length) return false;
    this.finalizePlaySession(false);
    this.token += 1;
    this.abortFade();
    this.pauseBothDecks();
    const removedItemIndex = this.queue.order[position] as number;
    this.queue.items.splice(removedItemIndex, 1);
    this.queue.order.splice(position, 1);
    this.queue.order = this.queue.order.map((index) => (index > removedItemIndex ? index - 1 : index));
    this.queue.history = this.queue.history
      .filter((entry) => entry !== position)
      .map((entry) => (entry > position ? entry - 1 : entry));
    this.queue.cursor = this.queue.order.length === 0 ? -1 : Math.min(position, this.queue.order.length - 1);
    this.currentItem = null;
    this.statusValue = "idle";
    this.errorValue = null;
    this.lastPositionMs = 0;
    this.handoff = null;
    this.handoffTarget = null;
    this.preloaded = false;
    this.autoSkipAt = null;
    this.skippedOrderPositions.clear();
    this.deckReady = { A: false, B: false };
    this.loadedTrack = { A: null, B: null };
    this.publishQueue();
    this.publish(true);
    return true;
  }

  /**
   * Empties the queue and stops playback (Queue panel → Clear, after confirmation). The
   * engine keeps its shuffle/repeat laws; the player bar goes back to "Nothing playing".
   */
  clearQueue(): void {
    this.finalizePlaySession(false);
    this.token += 1;
    this.abortFade();
    this.pauseBothDecks();
    this.queue = {
      items: [],
      order: [],
      cursor: -1,
      history: [],
      source: "queue",
      shuffle: this.queue.shuffle,
      repeat: this.queue.repeat,
    };
    this.currentItem = null;
    this.statusValue = "idle";
    this.errorValue = null;
    this.handoff = null;
    this.handoffTarget = null;
    this.preloaded = false;
    this.autoSkipAt = null;
    this.skippedOrderPositions.clear();
    this.deckReady = { A: false, B: false };
    this.loadedTrack = { A: null, B: null };
    this.publishQueue();
    this.publish(true);
  }

  /** Appends after the last order entry; a currently playing fade target is unaffected. */
  enqueue(item: QueueItem): void {
    const queueItem = cloneQueueItem(item);
    this.queue.items.push(queueItem);
    this.queue.order.push(this.queue.items.length - 1);
    this.publishQueue();
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
  }

  /** Removes an order position. Removing the playing item keeps its audio running (§5.5). */
  removeAt(orderPosition: number): boolean {
    const position = Math.floor(orderPosition);
    if (position < 0 || position >= this.queue.order.length) return false;
    if (this.queue.order.length === 1) {
      this.queue.items = [];
      this.queue.order = [];
      this.queue.cursor = -1;
      this.queue.history = [];
      this.stopPlayback("idle");
      // stopPlayback leaves currentItem set (other paths rely on it); an emptied queue must
      // not keep a phantom current track that a later Play() would resurrect.
      this.currentItem = null;
      this.skippedOrderPositions.clear();
      this.publish(true);
      this.publishQueue();
      return true;
    }

    const removedItemIndex = this.queue.order[position] as number;
    this.queue.items.splice(removedItemIndex, 1);
    this.queue.order.splice(position, 1);
    this.queue.order = this.queue.order.map((itemIndex) => (itemIndex > removedItemIndex ? itemIndex - 1 : itemIndex));
    this.queue.history = this.queue.history
      .filter((entry) => entry !== position)
      .map((entry) => (entry > position ? entry - 1 : entry));
    if (position === this.queue.cursor && this.currentItem !== null) {
      // Audio keeps running on the removed track; the next advance starts from the same cursor.
      this.queue.cursor = Math.min(position, this.queue.order.length - 1);
      this.handoffTarget = null;
      this.handoff = null;
    } else if (position < this.queue.cursor) {
      this.queue.cursor -= 1;
    }
    this.skippedOrderPositions.clear();
    this.publishQueue();
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
    return true;
  }

  moveAt(fromOrderPosition: number, toOrderPosition: number): boolean {
    const from = Math.floor(fromOrderPosition);
    const to = Math.floor(toOrderPosition);
    if (from < 0 || from >= this.queue.order.length || to < 0 || to >= this.queue.order.length || from === to) {
      return false;
    }
    const [moved] = this.queue.order.splice(from, 1);
    this.queue.order.splice(to, 0, moved as number);
    const playingItem = this.queue.cursor >= 0 ? this.queue.order[this.queue.cursor] : undefined;
    if (playingItem !== undefined) {
      // Keep the cursor pointing at the same playing item after a reorder.
      const index = this.queue.order.indexOf(playingItem);
      if (index >= 0) this.queue.cursor = index;
    }
    this.publishQueue();
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
    return true;
  }

  async jumpTo(orderPosition: number): Promise<boolean> {
    await this.ensureInitialised();
    const position = Math.floor(orderPosition);
    if (position < 0 || position >= this.queue.order.length) return false;
    this.skippedOrderPositions.clear();
    await this.startTrackAt(position);
    return true;
  }

  setShuffle(enabled: boolean): void {
    if (this.queue.shuffle === enabled) return;
    this.queue.shuffle = enabled;
    if (this.queue.order.length > 1) {
      if (enabled) {
        const permutation = shuffleOrder(Math.max(0, this.queue.cursor), this.queue.order.length, this.seed());
        const oldOrder = [...this.queue.order];
        this.queue.order = permutation.map((position) => oldOrder[position] as number);
        this.queue.cursor = 0;
      } else {
        const playingItem = this.queue.cursor >= 0 ? this.queue.order[this.queue.cursor] : undefined;
        this.queue.order = this.queue.order.map((_, index) => index);
        this.queue.cursor = playingItem === undefined ? 0 : playingItem;
      }
      this.queue.history = [];
    }
    this.skippedOrderPositions.clear();
    this.publishQueue();
    // The toggle must be visible before anything is playing: the player bar mirrors the
    // snapshot, so a queue-only publish would leave the button looking dead.
    this.publish(true);
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
  }

  setRepeat(mode: RepeatMode): void {
    if (this.queue.repeat === mode) return;
    this.queue.repeat = mode;
    this.publishQueue();
    this.publish(true);
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
  }

  cycleRepeat(): RepeatMode {
    const next: RepeatMode = this.queue.repeat === "off" ? "all" : this.queue.repeat === "all" ? "one" : "off";
    this.setRepeat(next);
    return next;
  }

  // -------------------------------------------------------------------------
  // Transport
  // -------------------------------------------------------------------------

  async play(): Promise<void> {
    await this.ensureInitialised();
    if (this.statusValue === "playing") return;
    if (this.currentItem === null) {
      if (this.queue.order.length === 0) return;
      const first = this.queue.cursor >= 0 ? this.queue.cursor : 0;
      await this.startTrackAt(first);
      return;
    }
    const token = ++this.token;
    try {
      if (this.statusValue === "ended" || (this.statusValue === "paused" && this.lastPositionMs >= this.currentDurationMs())) {
        this.backend.seek(this.activeSlot, 0);
      }
      await this.backend.play(this.activeSlot);
    } catch (error) {
      if (token === this.token) this.handleSlotError(this.activeSlot, parseBackendErrorCode(error), describeError(error));
      return;
    }
    if (token !== this.token) return;
    this.statusValue = "playing";
    this.errorValue = null;
    this.refreshHandoffPlan();
    this.publish(true);
  }

  pause(): void {
    if (this.statusValue !== "playing" && this.statusValue !== "loading") return;
    this.token += 1;
    if (this.fade !== null) {
      this.backend.pause(this.fade.from);
      this.backend.pause(this.fade.to);
      this.fade = null;
    } else {
      this.backend.pause(this.activeSlot);
    }
    this.statusValue = "paused";
    this.lastPositionMs = this.positionMs();
    this.publish(true);
  }

  async toggle(): Promise<void> {
    if (this.statusValue === "playing") this.pause();
    else await this.play();
  }

  stop(): void {
    this.stopPlayback("idle");
  }

  private stopPlayback(status: "idle" | "ended"): void {
    this.finalizePlaySession(false);
    this.token += 1;
    this.abortFade();
    if (this.currentItem !== null) {
      this.backend.pause(this.activeSlot);
      this.backend.seek(this.activeSlot, 0);
    }
    this.statusValue = status;
    this.errorValue = null;
    this.handoff = null;
    this.handoffTarget = null;
    this.preloaded = false;
    this.autoSkipAt = null;
    this.lastPositionMs = 0;
    this.publish(true);
  }

  /** Manual next; returns false when the queue law says "no-op" (off + last track). */
  async next(): Promise<boolean> {
    await this.ensureInitialised();
    if (this.currentItem === null) return false;
    if (this.statusValue === "error") this.autoSkipAt = null;
    const plan = planAdvance({
      cause: "manual",
      repeat: this.queue.repeat,
      shuffle: this.queue.shuffle,
      cursor: this.queue.cursor,
      orderLength: this.queue.order.length,
    });
    return (await this.applyAdvancePlan(plan)) === "started";
  }

  async previous(): Promise<boolean> {
    await this.ensureInitialised();
    if (this.currentItem === null) return false;
    const plan = planPrev({
      positionMs: this.positionMs(),
      cursor: this.queue.cursor,
      orderLength: this.queue.order.length,
      history: this.queue.history,
    });
    if (plan.kind === "none") return false;
    if (plan.kind === "restart") {
      this.backend.seek(this.activeSlot, 0);
      this.lastPositionMs = 0;
      this.publish(true);
      return true;
    }
    if (plan.kind === "history") {
      // The newest history entry is the track we are on (pushed when it started): drop it,
      // then step to the previous entry, falling back to the previous order entry (§5.5).
      if (this.queue.history.at(-1) === this.queue.cursor) this.queue.history.pop();
      const target = this.queue.history.pop();
      if (target === undefined) {
        const fallback = Math.max(0, this.queue.cursor - 1);
        if (fallback === this.queue.cursor) {
          this.backend.seek(this.activeSlot, 0);
          this.lastPositionMs = 0;
          this.publish(true);
          return true;
        }
        this.queue.cursor = fallback;
        this.skippedOrderPositions.clear();
        await this.startTrackAt(fallback);
        return true;
      }
      this.queue.cursor = target;
      this.skippedOrderPositions.clear();
      await this.startTrackAt(target);
      return true;
    }
    this.queue.cursor = plan.cursor;
    this.skippedOrderPositions.clear();
    await this.startTrackAt(plan.cursor);
    return true;
  }

  seek(positionMs: number): void {
    if (this.currentItem === null) return;
    if (this.fade !== null) {
      this.backend.pause(this.fade.from);
      this.backend.setGain(this.fade.from, 0, 0);
      this.fade = null;
      this.statusValue = "playing";
    }
    const duration = this.currentDurationMs();
    const clamped = Math.max(0, Math.min(Number.isFinite(positionMs) ? positionMs : 0, duration));
    this.backend.seek(this.activeSlot, clamped);
    this.lastPositionMs = clamped;
    if (this.statusValue === "ended") this.statusValue = "paused";
    if (this.statusValue === "playing" || this.statusValue === "paused") this.refreshHandoffPlan();
    this.publish(true);
  }

  seekBy(deltaMs: number): void {
    this.seek(this.positionMs() + deltaMs);
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  setVolume(volume: number): void {
    this.settings.volume = clampVolume(volume);
    this.backend.setVolume(this.settings.volume, this.settings.muted);
    this.publish(true);
  }

  adjustVolume(delta: number): void {
    this.setVolume(this.settings.volume + delta);
  }

  setMuted(muted: boolean): void {
    this.settings.muted = muted;
    this.backend.setVolume(this.settings.volume, muted);
    this.publish(true);
  }

  toggleMuted(): void {
    this.setMuted(!this.settings.muted);
  }

  setEqEnabled(enabled: boolean): void {
    this.settings.eqEnabled = enabled;
    this.backend.setEq(enabled, this.settings.eqGainsDb);
    this.publish(true);
  }

  setEqGain(band: number, gainDb: number): void {
    const index = Math.floor(band);
    if (index < 0 || index >= this.settings.eqGainsDb.length) return;
    this.settings.eqGainsDb = normalizeEqGains(
      this.settings.eqGainsDb.map((value, position) => (position === index ? gainDb : value)),
    );
    this.backend.setEq(this.settings.eqEnabled, this.settings.eqGainsDb);
    this.publish(true);
  }

  setCrossfadeMs(ms: number): void {
    const clamped = Number.isFinite(ms) ? Math.max(0, Math.min(12000, ms)) : 0;
    this.settings.crossfadeMs = clamped;
    this.refreshHandoffPlan();
    this.publish(true);
  }

  setReplayGain(mode: ReplayGainMode): void {
    this.settings.replayGain = mode;
    this.backend.setReplayGain(mode);
    this.publish(true);
  }

  /**
   * Routes playback to an output device (§5.9); null means the system default. Errors are
   * not swallowed: the Preferences control reports a failed switch and the previous output
   * stays in use. The backend initialises first, because the first switch is usually the one
   * that happens at boot, before anything has played.
   */
  async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.ensureInitialised();
    await this.backend.setSink(deviceId);
  }

  // -------------------------------------------------------------------------
  // Tick: handoff deadlines, auto-skip and throttled snapshots
  // -------------------------------------------------------------------------

  async tick(nowMs?: number): Promise<void> {
    if (this.disposed || this.ticking) return;
    this.ticking = true;
    try {
      const now = nowMs ?? this.now();
      if (this.statusValue === "error" && this.autoSkipAt !== null && now >= this.autoSkipAt) {
        this.autoSkipAt = null;
        const target = this.nextPlayablePosition(this.queue.cursor);
        if (target !== null) await this.startTrackAt(target);
        else this.publish(true);
        return;
      }
      if (this.statusValue !== "playing") return;

      if (this.fade !== null) {
        if (now >= this.fade.endsAt) this.finishFade();
      } else if (this.handoff !== null && this.currentItem !== null) {
        const position = this.positionMs();
        if (!this.preloaded && position >= this.handoff.preloadAtMs) await this.preloadStandby(now);
        if (this.handoff !== null && this.fade === null && position >= this.handoff.fadeStartMs) {
          await this.attemptFade(now);
        }
        if (this.fade === null && this.handoff !== null && position >= this.handoff.fadeStartMs) {
          const remaining = this.currentDurationMs() - position;
          if (!this.preloaded && remaining > DEGRADE_MIN_FADE_MS && now >= this.preloadRetryAt) {
            await this.preloadStandby(now);
          }
        }
      }

      // End watchdog: two identical positions at the end of the track mean `ended` never
      // arrived (device-less audio stacks do this). Advance through the normal ended path.
      if (this.statusValue === "playing" && this.fade === null) {
        const position = this.positionMs();
        const duration = this.currentDurationMs();
        const atEnd = duration > 0 && position >= duration - END_WATCHDOG_SLACK_MS;
        if (atEnd && position === this.watchdogPosition) {
          this.watchdogPosition = -1;
          this.handleSlotEnded(this.activeSlot);
          return;
        }
        this.watchdogPosition = atEnd ? position : -1;
      }

      if (this.statusValue === "playing" && now - this.lastPublishAt >= SNAPSHOT_INTERVAL_MS) {
        this.publish(true);
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Wall-clock jump after OS sleep/resume: re-anchor from the element and tick (§5.9). */
  async handlePowerResume(wallAdvancedMs: number): Promise<void> {
    if (this.disposed) return;
    if (this.statusValue === "playing" && wallAdvancedMs > 2_000) {
      this.refreshHandoffPlan();
      await this.tick();
    }
  }

  /**
   * Device loss / suspended context recovery (§5.9): resume twice; if that fails, rebuild the
   * backend from the injected factory, reload the current track, restore position and state.
   */
  async recover(): Promise<void> {
    if (this.disposed) return;
    if (this.recovering !== null) return this.recovering;
    this.recovering = this.recoverInternal().finally(() => {
      this.recovering = null;
    });
    return this.recovering;
  }

  private async recoverInternal(): Promise<void> {
    const wasPlaying = this.statusValue === "playing";
    const item = this.currentItem;
    const position = this.positionMs();
    let resumed = false;
    for (let attempt = 0; attempt < 2 && !resumed; attempt += 1) {
      try {
        await this.backend.resume();
        resumed = true;
      } catch {
        resumed = false;
      }
    }
    if (resumed) {
      this.statusValue = wasPlaying ? "playing" : this.statusValue;
      this.publish(true);
      return;
    }

    try {
      await this.backend.dispose();
    } catch {
      // The old backend is being replaced; nothing to preserve.
    }
    this.initialised = false;
    this.deckReady = { A: false, B: false };
    this.loadedTrack = { A: null, B: null };
    this.backend = this.deps.createBackend();
    await this.ensureInitialised();
    if (item !== null) {
      try {
        await this.backend.load(this.activeSlot, toBackendTrack(item));
        this.deckReady[this.activeSlot] = true;
        this.loadedTrack[this.activeSlot] = item;
        this.backend.seek(this.activeSlot, position);
        if (wasPlaying) await this.backend.play(this.activeSlot);
        this.statusValue = wasPlaying ? "playing" : "paused";
        this.lastPositionMs = position;
        this.errorValue = null;
        this.refreshHandoffPlan();
        this.publish(true);
        return;
      } catch (error) {
        this.errorValue = {
          trackId: item.trackId,
          code: parseBackendErrorCode(error),
          message: describeError(error),
          recoverable: true,
        };
      }
    }
    this.statusValue = "paused";
    if (this.errorValue === null) {
      this.errorValue = { trackId: item?.trackId ?? null, code: "DEVICE_LOST", message: "audio output lost", recoverable: true };
    }
    this.publish(true);
    this.deps.onPlayerError?.(this.errorValue);
  }

  // -------------------------------------------------------------------------
  // Introspection
  // -------------------------------------------------------------------------

  /**
   * Spectrum data for the visualizer. Fills `target` with byte magnitudes and
   * returns it, or null when the current backend has no analyser (e.g. a closed context).
   */
  readAnalyser(target: Uint8Array): Uint8Array | null {
    return this.backend.readAnalyser(target);
  }


  getSnapshot(): PlayerSnapshot {
    const item = this.currentItem;
    return {
      status: this.statusValue,
      trackId: item?.trackId ?? null,
      title: item?.title ?? null,
      artistName: item?.artistName ?? null,
      albumTitle: item?.albumTitle ?? null,
      artId: item?.artId ?? null,
      durationMs: item === null ? 0 : this.currentDurationMs(),
      positionMs: this.positionMs(),
      volume: this.settings.volume,
      muted: this.settings.muted,
      shuffle: this.queue.shuffle,
      repeat: this.queue.repeat,
      eqEnabled: this.settings.eqEnabled,
      crossfadeMs: this.settings.crossfadeMs,
      replayGain: this.settings.replayGain,
      error: this.errorValue,
    };
  }

  /**
   * The settings the engine currently holds (volume/muted/EQ/crossfade/ReplayGain). Used by
   * session restore, which has to persist settings the snapshot does not carry.
   */
  readSettings(): EngineSettings {
    return { ...this.settings, eqGainsDb: [...this.settings.eqGainsDb] };
  }

  getQueue(): QueueState {
    return {
      items: this.queue.items.map(cloneQueueItem),
      order: [...this.queue.order],
      cursor: this.queue.cursor,
      history: [...this.queue.history],
      source: this.queue.source,
      shuffle: this.queue.shuffle,
      repeat: this.queue.repeat,
    };
  }

  getSettings(): EngineSettings {
    return { ...this.settings, eqGainsDb: [...this.settings.eqGainsDb] };
  }

  /** Diagnostics + unit tests: the plan the current track is following. */
  getHandoffPlan(): HandoffPlan | null {
    return this.handoff === null ? null : { ...this.handoff };
  }

  subscribe(listener: (snapshot: PlayerSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  subscribeQueue(listener: (queue: QueueState) => void): () => void {
    this.queueListeners.add(listener);
    return () => this.queueListeners.delete(listener);
  }

  /** Single command path for the store / MediaSession / tray (§5.8). */
  applyCommand(command: PlayerCommand): DispatchResult {
    switch (command.type) {
      case "play":
        void this.play();
        return { accepted: true };
      case "pause":
        this.pause();
        return { accepted: true };
      case "toggle":
        void this.toggle();
        return { accepted: true };
      case "stop":
        this.stop();
        return { accepted: true };
      case "next":
        void this.next();
        return { accepted: true };
      case "previous":
        void this.previous();
        return { accepted: true };
      case "seek":
        this.seek(command.positionMs);
        return { accepted: true };
      case "seekBy":
        this.seekBy(command.deltaMs);
        return { accepted: true };
      case "setVolume":
        this.setVolume(command.volume);
        return { accepted: true };
      case "adjustVolume":
        this.adjustVolume(command.delta);
        return { accepted: true };
      case "setMuted":
        this.setMuted(command.muted);
        return { accepted: true };
      case "setShuffle":
        this.setShuffle(command.enabled);
        return { accepted: true };
      case "setRepeat":
        this.setRepeat(command.mode);
        return { accepted: true };
      case "cycleRepeat":
        this.cycleRepeat();
        return { accepted: true };
      case "setEqEnabled":
        this.setEqEnabled(command.enabled);
        return { accepted: true };
      case "setEqGain":
        this.setEqGain(command.band, command.gainDb);
        return { accepted: true };
      case "setCrossfadeMs":
        this.setCrossfadeMs(command.ms);
        return { accepted: true };
      case "focusWindow":
        return { accepted: false };
      default:
        return { accepted: false };
    }
  }

  // -------------------------------------------------------------------------
  // Internals: starting tracks, handoff, advancement, failures
  // -------------------------------------------------------------------------

  private async startTrackAt(
    orderPosition: number,
    options: { autoplay?: boolean; positionMs?: number } = {},
  ): Promise<void> {
    this.finalizePlaySession(false);
    this.watchdogPosition = -1;
    const allowAutoSkip = options.autoplay !== false;
    const token = ++this.token;
    const item = this.itemAtOrder(orderPosition);
    if (item === null) {
      this.stopPlayback("ended");
      return;
    }
    this.abortFade();
    this.pauseBothDecks();
    this.statusValue = "loading";
    this.errorValue = null;
    this.autoSkipAt = null;
    this.queue.cursor = orderPosition;
    this.currentItem = item;
    this.lastPositionMs = 0;
    this.publish(true);
    this.publishQueue();

    const track = toBackendTrack(item);
    try {
      await this.backend.load(this.activeSlot, track);
    } catch (error) {
      if (token !== this.token) return;
      this.handleActiveLoadFailure(item, error, allowAutoSkip);
      return;
    }
    if (token !== this.token) return;
    this.deckReady[this.activeSlot] = true;
    this.loadedTrack[this.activeSlot] = item;
    this.skippedOrderPositions.delete(orderPosition);

    if (options.autoplay === false) {
      const restoredPosition = Math.max(0, Math.floor(options.positionMs ?? 0));
      if (restoredPosition > 0) {
        try {
          this.backend.seek(this.activeSlot, restoredPosition);
          this.lastPositionMs = restoredPosition;
        } catch {
          // A deck that cannot seek simply starts from zero; never fail a restore for that.
        }
      }
      this.statusValue = "paused";
      this.errorValue = null;
      this.publish(true);
      this.publishQueue();
      return;
    }

    try {
      await this.backend.play(this.activeSlot);
    } catch (error) {
      if (token !== this.token) return;
      this.handleActiveLoadFailure(item, error, allowAutoSkip);
      return;
    }
    if (token !== this.token) return;

    this.statusValue = "playing";
    this.errorValue = null;
    this.consecutiveFailures = 0;
    this.beginPlaySession();
    this.pushHistory(orderPosition);
    this.refreshHandoffPlan();
    this.publish(true);
    this.publishQueue();
  }

  private handleActiveLoadFailure(item: QueueItem, error: unknown, allowAutoSkip = true): void {
    const code = parseBackendErrorCode(error);
    if (code === "DEVICE_LOST" || code === "CONTEXT_SUSPENDED") {
      void this.recover();
      return;
    }
    this.consecutiveFailures += 1;
    this.errorValue = {
      trackId: item.trackId,
      code,
      message: describeError(error),
      recoverable: true,
    };
    if (code === "LOAD_FAILED" || code === "FILE_MISSING") this.deps.onTrackMissing?.(item.trackId);
    this.statusValue = "error";
    this.skippedOrderPositions.add(this.queue.cursor);
    this.deps.onPlayerError?.(this.errorValue);
    this.publish(true);

    if (this.consecutiveFailures >= MAX_CONSECUTIVE_LOAD_FAILURES) {
      this.autoSkipAt = null;
      this.errorValue = {
        trackId: item.trackId,
        code: "LOAD_FAILED",
        message: `stopped after ${this.consecutiveFailures} consecutive load failures`,
        recoverable: false,
      };
      this.publish(true);
      return;
    }
    // A restored queue (autoplay:false) must stay put on failure: the user decides when to
    // play, so a vanished file must never start the next track unprompted on launch.
    if (!allowAutoSkip) {
      this.autoSkipAt = null;
      return;
    }
    const next = this.nextPlayablePosition(this.queue.cursor);
    this.autoSkipAt = next === null ? null : this.now() + AUTO_SKIP_DELAY_MS;
    if (next === null) this.backend.pause(this.activeSlot);
  }

  private refreshHandoffPlan(): void {
    const item = this.currentItem;
    if (item === null || (this.statusValue !== "playing" && this.statusValue !== "paused" && this.statusValue !== "loading")) {
      this.handoff = null;
      this.handoffTarget = null;
      return;
    }
    this.handoffTarget = this.resolveHandoffTarget();
    this.handoff =
      this.handoffTarget === null
        ? null
        : planHandoff({
            durationMs: this.currentDurationMs(),
            crossfadeMs: this.settings.crossfadeMs,
            hasNext: true,
            maskedSeam: this.backend.capabilities.gapless === "masked",
          });
    this.preloaded = false;
    this.preloadRetryAt = 0;
  }

  /** Next order position the handoff should target, including a repeat-all wrap (§5.4). */
  private resolveHandoffTarget(): number | null {
    if (this.queue.repeat === "one") return null;
    const next = this.nextPlayablePosition(this.queue.cursor);
    if (next !== null) return next;
    if (this.queue.repeat === "all" && !this.queue.shuffle) {
      const first = this.firstPlayablePosition();
      if (first !== null && first !== this.queue.cursor) return first;
    }
    return null;
  }

  private nextPlayablePosition(fromOrderIndex: number): number | null {
    for (let position = fromOrderIndex + 1; position < this.queue.order.length; position += 1) {
      if (!this.skippedOrderPositions.has(position)) return position;
    }
    return null;
  }

  private firstPlayablePosition(): number | null {
    for (let position = 0; position < this.queue.order.length; position += 1) {
      if (!this.skippedOrderPositions.has(position)) return position;
    }
    return null;
  }

  private async preloadStandby(now: number): Promise<void> {
    const target = this.handoffTarget;
    if (target === null || this.handoff === null || this.preloaded || this.fade !== null) return;
    const item = this.itemAtOrder(target);
    if (item === null) return;
    if (now < this.preloadRetryAt) return;

    const slot = otherSlot(this.activeSlot);
    if (this.deckReady[slot] && this.loadedTrack[slot]?.trackId === item.trackId) {
      this.preloaded = true;
      this.consecutiveFailures = 0;
      return;
    }
    this.deckReady[slot] = false;
    this.loadedTrack[slot] = null;
    try {
      await this.backend.load(slot, toBackendTrack(item));
    } catch (error) {
      if (this.fade !== null) return;
      const code = parseBackendErrorCode(error);
      this.consecutiveFailures += 1;
      this.skippedOrderPositions.add(target);
      this.preloadRetryAt = now + LOAD_RETRY_MS;
      if (code === "LOAD_FAILED" || code === "FILE_MISSING") this.deps.onTrackMissing?.(item.trackId);
      if (this.consecutiveFailures >= MAX_CONSECUTIVE_LOAD_FAILURES) {
        this.autoSkipAt = null;
        this.statusValue = "error";
        this.errorValue = {
          trackId: this.currentItem?.trackId ?? null,
          code: "LOAD_FAILED",
          message: `stopped after ${this.consecutiveFailures} consecutive load failures`,
          recoverable: false,
        };
        this.deps.onPlayerError?.(this.errorValue);
        this.publish(true);
        return;
      }
      // Try the next candidate on the next tick; the active deck keeps playing.
      this.handoffTarget = this.resolveHandoffTarget();
      if (this.handoffTarget === null) {
        this.handoff = null;
        this.preloaded = false;
      }
      this.publish(true);
      return;
    }
    this.deckReady[slot] = true;
    this.loadedTrack[slot] = item;
    this.preloaded = true;
    this.preloadRetryAt = 0;
    // A successful load breaks the run: scattered missing files must not accumulate
    // towards the consecutive-failure stop.
    this.consecutiveFailures = 0;
  }

  private async attemptFade(now: number): Promise<void> {
    if (this.fade !== null || this.handoff === null) return;
    const target = this.handoffTarget;
    if (target === null) {
      this.handoff = null;
      return;
    }
    const remaining = this.currentDurationMs() - this.positionMs();
    if (remaining <= DEGRADE_MIN_FADE_MS) return; // too short to mask; advance on `ended` instead
    const standby = otherSlot(this.activeSlot);
    const standbyItem = this.loadedTrack[standby];
    const targetItem = this.itemAtOrder(target);
    if (targetItem === null) return;
    if (!this.deckReady[standby] || standbyItem?.trackId !== targetItem.trackId) {
      if (now >= this.preloadRetryAt) await this.preloadStandby(now);
      if (!this.deckReady[standby] || this.loadedTrack[standby]?.trackId !== targetItem.trackId) return; // degrade
    }

    const token = ++this.token;
    try {
      await this.backend.play(standby);
    } catch (error) {
      if (token !== this.token) return;
      const code = parseBackendErrorCode(error);
      this.consecutiveFailures += 1;
      this.deckReady[standby] = false;
      this.loadedTrack[standby] = null;
      this.skippedOrderPositions.add(target);
      if (code === "LOAD_FAILED" || code === "FILE_MISSING") this.deps.onTrackMissing?.(targetItem.trackId);
      this.preloadRetryAt = now + DEGRADE_RETRY_MS;
      this.handoffTarget = this.resolveHandoffTarget();
      if (this.handoffTarget === null) this.handoff = null;
      return;
    }
    if (token !== this.token) return;

    const fadeMs = this.handoff.fadeMs;
    const from = this.activeSlot;
    this.consecutiveFailures = 0;
    this.finalizeSessionAtHandoff();
    this.queue.cursor = target;
    this.currentItem = targetItem;
    this.beginPlaySession();
    this.pushHistory(target);
    this.lastPositionMs = 0;
    this.backend.crossfade(from, standby, fadeMs);
    this.fade = { from, to: standby, endsAt: now + Math.max(0, fadeMs) };
    this.activeSlot = standby;
    this.statusValue = "playing";
    this.refreshHandoffPlan();
    this.publish(true);
    this.publishQueue();
  }

  private finishFade(): void {
    const fade = this.fade;
    if (fade === null) return;
    this.fade = null;
    this.backend.pause(fade.from);
    this.backend.setGain(fade.from, 0, 0);
    this.statusValue = "playing";
    this.publish(true);
  }

  private async applyAdvancePlan(plan: AdvancePlan): Promise<AdvanceOutcome> {
    switch (plan.kind) {
      case "replay": {
        this.backend.seek(this.activeSlot, 0);
        this.lastPositionMs = 0;
        // A naturally-ended media element is paused at its end: seeking alone does not restart
        // it, and the engine's status is still "playing" at this point. The resume must be
        // explicit or repeat-one sits silently at 0:00 while the UI claims it is playing
        // (the "press play twice" bug reported after real-device use).
        try {
          await this.backend.play(this.activeSlot);
        } catch (error) {
          this.handleActiveLoadFailure(this.currentItem as QueueItem, error);
          return "noop";
        }
        this.statusValue = "playing";
        this.refreshHandoffPlan();
        this.publish(true);
        return "started";
      }
      case "advance": {
        const target = this.resolveAdvanceTarget(plan.cursor);
        if (target === null) {
          this.stopPlayback("ended");
          return "stopped";
        }
        await this.startTrackAt(target);
        return "started";
      }
      case "reshuffle": {
        const current = this.currentItem;
        const currentOrderIndex = plan.excludeOrderIndex;
        const reshuffled = reshuffleOrder(this.queue.order, currentOrderIndex, this.seed());
        const excludedItemIndex = this.queue.order[currentOrderIndex];
        if (reshuffled.length === 0 || current === null || excludedItemIndex === undefined) {
          // Nothing else exists to shuffle in: replay the only track. Same rule as `replay`:
          // the ended element must be told to play again.
          this.backend.seek(this.activeSlot, 0);
          try {
            await this.backend.play(this.activeSlot);
          } catch (error) {
            this.handleActiveLoadFailure(this.currentItem as QueueItem, error);
            return "noop";
          }
          this.statusValue = "playing";
          this.refreshHandoffPlan();
          this.publish(true);
          return "started";
        }
        // The just-finished track is excluded from the front of the new pass, not from the
        // queue: append it last so the order keeps every item (assigning the truncated
        // permutation dropped one track per wrap).
        this.queue.order = [...reshuffled, excludedItemIndex];
        this.queue.cursor = 0;
        this.queue.history = [];
        this.skippedOrderPositions.clear();
        await this.startTrackAt(0);
        return "started";
      }
      case "stop":
        this.stopPlayback("ended");
        return "stopped";
      case "none":
      default:
        return "noop";
    }
  }

  /**
   * Turns a planned target into a real one: failed positions are skipped, and a repeat-all
   * wrap keeps looking until something playable is found or the whole order is exhausted.
   */
  private resolveAdvanceTarget(plannedCursor: number): number | null {
    if (this.queue.order.length === 0) return null;
    const repeatAll = this.queue.repeat === "all";
    let position = plannedCursor;
    for (let attempts = 0; attempts < this.queue.order.length; attempts += 1) {
      if (!this.skippedOrderPositions.has(position)) return position;
      if (!repeatAll) return null;
      position = (position + 1) % this.queue.order.length;
    }
    return null;
  }

  private pushHistory(orderPosition: number): void {
    this.queue.history.push(orderPosition);
    const limit = this.queue.order.length * 2 + 16;
    if (this.queue.history.length > limit) this.queue.history.splice(0, this.queue.history.length - limit);
  }

  private abortFade(): void {
    const fade = this.fade;
    if (fade === null) return;
    this.fade = null;
    this.backend.pause(fade.from);
    this.backend.setGain(fade.from, 0, 0);
  }

  private pauseBothDecks(): void {
    this.backend.pause("A");
    this.backend.pause("B");
  }

  private handleSlotEnded(slot: DeckSlot): void {
    if (this.disposed || this.fade !== null || slot !== this.activeSlot) return;
    if (this.statusValue !== "playing") return;
    this.finalizePlaySession(true);
    const plan = planAdvance({
      cause: "ended",
      repeat: this.queue.repeat,
      shuffle: this.queue.shuffle,
      cursor: this.queue.cursor,
      orderLength: this.queue.order.length,
    });
    void this.applyAdvancePlan(plan).catch((error: unknown) => {
      this.handleActiveLoadFailure(this.currentItem as QueueItem, error);
    });
  }

  private handleSlotError(slot: DeckSlot, code: BackendErrorCode, message: string): void {
    if (this.disposed) return;
    if (code === "CONTEXT_SUSPENDED" || code === "DEVICE_LOST") {
      void this.recover();
      return;
    }
    const item = slot === this.activeSlot ? this.currentItem : this.loadedTrack[slot];
    if (item === null) return;
    if (slot === this.activeSlot) {
      this.handleActiveLoadFailure(item, new PlaybackBackendError(code, message));
      return;
    }
    // A standby failure is a preload failure: mark the target skipped and retry later.
    const target = this.handoffTarget;
    if (target !== null) this.skippedOrderPositions.add(target);
    this.deckReady[slot] = false;
    this.loadedTrack[slot] = null;
    if (code === "LOAD_FAILED" || code === "FILE_MISSING") this.deps.onTrackMissing?.(item.trackId);
    this.consecutiveFailures += 1;
    this.preloadRetryAt = this.now() + LOAD_RETRY_MS;
    this.handoffTarget = this.resolveHandoffTarget();
    if (this.handoffTarget === null) this.handoff = null;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private itemAtOrder(orderPosition: number): QueueItem | null {
    const itemIndex = this.queue.order[orderPosition];
    if (itemIndex === undefined) return null;
    return this.queue.items[itemIndex] ?? null;
  }

  /** Starts counting a play session for the current item (idempotent while paused). */
  private beginPlaySession(): void {
    if (this.playSession !== null || this.currentItem === null) return;
    this.playSession = { trackId: this.currentItem.trackId, source: this.queue.source };
  }

  /**
   * Closes the current play session and reports it. `completed` is true only when the deck
   * reached the end naturally; every other exit (skip, new queue, pause-free quit) reports
   * the position reached, and the data layer decides whether that counts as a play.
   */
  private finalizePlaySession(completed: boolean): void {
    const session = this.playSession;
    this.playSession = null;
    if (session === null || this.deps.onPlayFinished === undefined) return;
    const reported = completed ? this.currentDurationMs() : this.lastPositionMs;
    const msPlayed = Math.max(0, Math.round(reported));
    this.deps.onPlayFinished({
      trackId: session.trackId,
      playedAt: this.now(),
      msPlayed,
      completed,
      source: session.source,
    });
  }

  /**
   * Closes the session at a masked-seam handoff, where the outgoing deck never reaches
   * `ended` (the next track starts under the seam). It counts as completed when the deck was
   * within the seam window of its end, which is what a listener experiences.
   */
  private finalizeSessionAtHandoff(): void {
    const session = this.playSession;
    this.playSession = null;
    if (session === null || this.deps.onPlayFinished === undefined) return;
    const position = this.positionMs();
    const duration = this.currentDurationMs();
    const completed = duration > 0 && position >= duration - HANDOFF_SEAM_SLACK_MS;
    this.deps.onPlayFinished({
      trackId: session.trackId,
      playedAt: this.now(),
      msPlayed: Math.max(0, Math.round(completed ? duration : position)),
      completed,
      source: session.source,
    });
  }

  private positionMs(): number {
    if (this.currentItem === null) return 0;
    // While a new track is loading the active deck still holds the *previous* track, so asking
    // it for a position would publish the old track's time against the new track's duration —
    // the progress bar then jumps to a leftover position and corrects itself a moment later.
    if (this.statusValue === "idle" || this.statusValue === "ended" || this.statusValue === "loading") {
      return this.lastPositionMs;
    }
    const position = this.backend.position(this.activeSlot);
    if (Number.isFinite(position) && position > 0) {
      this.lastPositionMs = position;
      return position;
    }
    return this.lastPositionMs;
  }

  private currentDurationMs(): number {
    if (this.currentItem === null) return 0;
    if (this.statusValue === "idle" || this.statusValue === "loading") return this.currentItem.durationMs;
    const fromElement = this.backend.duration(this.activeSlot);
    if (Number.isFinite(fromElement) && fromElement > 0) return fromElement;
    return this.currentItem.durationMs;
  }

  private publishQueue(): void {
    const queue = this.getQueue();
    for (const listener of this.queueListeners) {
      try {
        listener(queue);
      } catch {
        // A broken mirror must never break audio.
      }
    }
    this.deps.onQueueChange?.(queue);
  }

  private publish(force: boolean): void {
    const now = this.now();
    if (!force && now - this.lastPublishAt < SNAPSHOT_INTERVAL_MS) return;
    this.lastPublishAt = now;
    const snapshot = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snapshot);
      } catch {
        // A broken mirror (store subscriber) must never break audio.
      }
    }
  }
}

/** QueueItem -> BackendTrack: the engine never sees a filesystem path, only the media URL. */
function toBackendTrack(item: QueueItem): BackendTrack {
  return {
    trackId: item.trackId,
    url: trackMediaUrl(item.trackId),
    durationMs: item.durationMs,
    gainTrackDb: item.gainTrackDb,
    gainAlbumDb: item.gainAlbumDb,
    codec: item.codec,
  };
}

function cloneQueueItem(item: QueueItem): QueueItem {
  return { ...item };
}
