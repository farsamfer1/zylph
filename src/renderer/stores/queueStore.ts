/**
 * Renderer queue store: a mirror of the engine's queue truth.
 *
 * The engine owns items/order/cursor/history and advances them itself at fade start; this
 * store only mirrors the snapshot published on every change and forwards user intents back
 * to the engine. Mutating the mirror directly would put playback truth in two places.
 *
 * Wiring: `attachQueueMirror(engine)` is called by `attachPlayerEngine`; UI code reads
 * `useQueueStore.getState()` (or a selector) and calls its actions.
 */
import { create } from "zustand";
import type { PlaybackEngine } from "../audio/engine";
import type { PlayHistorySource, QueueItem, QueueState, RepeatMode } from "../audio/types";

export const EMPTY_QUEUE: QueueState = {
  items: [],
  order: [],
  cursor: -1,
  history: [],
  source: "queue",
  shuffle: false,
  repeat: "off",
};

export interface QueueStoreState extends QueueState {
  /** Engine-only mirror update. */
  applyQueue(queue: QueueState): void;
  /** Replaces the queue and starts playing `startIndex` (delegates to the engine). */
  loadQueue(items: QueueItem[], startIndex?: number, source?: PlayHistorySource): Promise<void>;
  enqueue(item: QueueItem): void;
  playNext(item: QueueItem): void;
  jumpTo(orderPosition: number): Promise<boolean>;
  removeAt(orderPosition: number): boolean;
  /** Removes the playing item and stops its audio (queue panel action). */
  removeCurrent(): boolean;
  /** Empties the queue and stops playback. */
  clear(): void;
  moveAt(fromOrderPosition: number, toOrderPosition: number): boolean;
  toggleShuffle(): void;
  cycleRepeat(): void;
  setRepeat(mode: RepeatMode): void;
  /** The playing item, or null when the queue is empty. */
  currentItem(): QueueItem | null;
  /** Upcoming order positions after the cursor, in play order. */
  upcoming(): QueueItem[];
}

let engine: PlaybackEngine | null = null;
let unsubscribe: (() => void) | null = null;

export function attachQueueMirror(nextEngine: PlaybackEngine): void {
  detachQueueMirror();
  engine = nextEngine;
  useQueueStore.getState().applyQueue(nextEngine.getQueue());
  unsubscribe = nextEngine.subscribeQueue((queue) => useQueueStore.getState().applyQueue(queue));
}

export function detachQueueMirror(): void {
  unsubscribe?.();
  unsubscribe = null;
  engine = null;
}

export const useQueueStore = create<QueueStoreState>()((set, get) => ({
  ...EMPTY_QUEUE,
  applyQueue: (queue) => set({ ...queue }),
  loadQueue: async (items, startIndex = 0, source = "queue") => {
    await engine?.loadQueue(items, startIndex, source);
  },
  enqueue: (item) => engine?.enqueue(item),
  playNext: (item) => engine?.playNext(item),
  jumpTo: async (orderPosition) => (engine === null ? false : engine.jumpTo(orderPosition)),
  removeAt: (orderPosition) => (engine === null ? false : engine.removeAt(orderPosition)),
  removeCurrent: () => (engine === null ? false : engine.removeCurrent()),
  clear: () => engine?.clearQueue(),
  moveAt: (from, to) => (engine === null ? false : engine.moveAt(from, to)),
  toggleShuffle: () => engine?.setShuffle(!get().shuffle),
  cycleRepeat: () => {
    engine?.cycleRepeat();
  },
  setRepeat: (mode) => engine?.setRepeat(mode),
  currentItem: () => {
    const { items, order, cursor } = get();
    const itemIndex = order[cursor];
    return itemIndex === undefined ? null : items[itemIndex] ?? null;
  },
  upcoming: () => {
    const { items, order, cursor } = get();
    return order
      .slice(cursor + 1)
      .map((itemIndex) => items[itemIndex])
      .filter((item): item is QueueItem => item !== undefined);
  },
}));
