import type { EngineSettings, QueueItem, RepeatMode } from "../audio/types";
import { getPlayerEngine, usePlayerStore } from "../stores/playerStore";
import { useQueueStore } from "../stores/queueStore";
import { useUiStore, type View } from "../stores/uiStore";

/**
 * Session restore: on relaunch the app comes back the way it was left —
 * the view, the scroll position, the queue, the track paused where it stopped, and the playback
 * settings (volume, EQ, crossfade, ReplayGain, shuffle/repeat).
 *
 * The store in the main window is the source of truth, so the snapshot lives in `localStorage`
 * of that renderer (per user-data directory). Writes are coalesced: playback position changes
 * every tick, and a session file written at 60 Hz would be a silly way to lose a track.
 */

const STORAGE_KEY = "zylph.session.v1";
const WRITE_INTERVAL_MS = 800;
const MAX_QUEUE_ITEMS = 500;

export interface SavedSettings {
  volume: number;
  muted: boolean;
  eqEnabled: boolean;
  eqGainsDb: number[];
  crossfadeMs: number;
  replayGain: EngineSettings["replayGain"];
  shuffle: boolean;
  repeat: RepeatMode;
}

export interface SessionData {
  version: 1;
  view: View | null;
  scroll: Record<string, number>;
  settings: SavedSettings;
  queue: QueueItem[];
  order: number[];
  cursor: number;
  positionMs: number;
}

const DEFAULT_SETTINGS: SavedSettings = {
  volume: 1,
  muted: false,
  eqEnabled: true,
  eqGainsDb: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  crossfadeMs: 0,
  replayGain: "off",
  shuffle: false,
  repeat: "off",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, numeric));
};

const clampGains = (value: unknown): number[] => {
  if (!Array.isArray(value) || value.length !== 10) return [...DEFAULT_SETTINGS.eqGainsDb];
  return value.map((gain) => clamp(gain, -12, 12, 0));
};

const isRepeatMode = (value: unknown): value is RepeatMode =>
  value === "off" || value === "one" || value === "all";

const isReplayGain = (value: unknown): value is EngineSettings["replayGain"] =>
  value === "off" || value === "track" || value === "album";

/** Only library-ish views come back; a search or the immersive overlay always start closed. */
function parseView(value: unknown): View | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case "tracks":
    case "albums":
    case "artists":
      return { kind: value.kind };
    case "loved":
      return { kind: "loved" };
    case "folders":
    case "settings":
      // Sessions saved before Preferences existed called the Folders screen "Settings".
      return { kind: "folders" };
    case "preferences":
      return { kind: "preferences" };
    case "album":
      return typeof value.albumId === "number" ? { kind: "album", albumId: value.albumId } : null;
    case "artist":
      return typeof value.artistId === "number"
        ? { kind: "artist", artistId: value.artistId }
        : null;
    case "playlist":
      return typeof value.playlistId === "number"
        ? { kind: "playlist", playlistId: value.playlistId }
        : null;
    default:
      return null;
  }
}

const isQueueItem = (value: unknown): value is QueueItem =>
  isRecord(value) &&
  typeof value.trackId === "number" &&
  typeof value.title === "string" &&
  typeof value.durationMs === "number";

function parseSession(raw: string): SessionData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null;

  const settings: SavedSettings = {
    volume: clamp(parsed.settings && isRecord(parsed.settings) ? parsed.settings.volume : null, 0, 1, DEFAULT_SETTINGS.volume),
    muted: typeof (parsed.settings as Record<string, unknown> | undefined)?.muted === "boolean"
      ? Boolean((parsed.settings as Record<string, unknown>).muted)
      : DEFAULT_SETTINGS.muted,
    eqEnabled: Boolean((parsed.settings as Record<string, unknown> | undefined)?.eqEnabled ?? true),
    eqGainsDb: clampGains((parsed.settings as Record<string, unknown> | undefined)?.eqGainsDb),
    crossfadeMs: clamp((parsed.settings as Record<string, unknown> | undefined)?.crossfadeMs, 0, 12_000, 0),
    replayGain: isReplayGain((parsed.settings as Record<string, unknown> | undefined)?.replayGain)
      ? ((parsed.settings as Record<string, unknown>).replayGain as EngineSettings["replayGain"])
      : "off",
    shuffle: Boolean((parsed.settings as Record<string, unknown> | undefined)?.shuffle),
    repeat: isRepeatMode((parsed.settings as Record<string, unknown> | undefined)?.repeat)
      ? ((parsed.settings as Record<string, unknown>).repeat as RepeatMode)
      : "off",
  };

  const items = Array.isArray(parsed.queue)
    ? parsed.queue.filter(isQueueItem).slice(0, MAX_QUEUE_ITEMS)
    : [];
  const order = Array.isArray(parsed.order)
    ? parsed.order.filter((index): index is number => Number.isInteger(index))
    : [];
  const scroll: Record<string, number> = {};
  if (isRecord(parsed.scroll)) {
    for (const [key, value] of Object.entries(parsed.scroll)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) scroll[key] = value;
    }
  }

  return {
    version: 1,
    view: parseView(parsed.view),
    scroll,
    settings,
    queue: items,
    order,
    cursor: typeof parsed.cursor === "number" ? parsed.cursor : -1,
    positionMs: typeof parsed.positionMs === "number" ? Math.max(0, parsed.positionMs) : 0,
  };
}

let cached: SessionData | null | undefined;
let writeTimer: ReturnType<typeof setTimeout> | null = null;
const scrollMemory: Record<string, number> = {};


/** Parsed once per renderer boot; a corrupt snapshot behaves like no snapshot. */
export function loadSession(): SessionData | null {
  if (cached !== undefined) return cached;
  try {
    cached = parseSession(localStorage.getItem(STORAGE_KEY) ?? "");
  } catch {
    cached = null;
  }
  if (cached) {
    for (const [key, value] of Object.entries(cached.scroll)) scrollMemory[key] = value;
  }
  return cached;
}

export function restoredView(): View | null {
  return loadSession()?.view ?? null;
}

export function restoredScrollTop(key: string): number {
  return loadSession() ? (scrollMemory[key] ?? 0) : 0;
}

/** Remembers an offset that must survive the scroller unmounting (e.g. navigating away). */
export function rememberScrollTop(key: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  scrollMemory[key] = Math.round(value);
  scheduleSessionSave();
}

export function restoredSettings(): SavedSettings {
  return loadSession()?.settings ?? DEFAULT_SETTINGS;
}

/** The queue snapshot to restore, or null when there is nothing worth restoring. */
export function restoredQueue(): { items: QueueItem[]; order: number[]; cursor: number; positionMs: number } | null {
  const session = loadSession();
  if (!session || session.queue.length === 0 || session.cursor < 0) return null;
  return {
    items: session.queue,
    order: session.order,
    cursor: session.cursor,
    positionMs: session.positionMs,
  };
}

/**
 * The slice of queue truth that fits the snapshot cap, kept internally consistent:
 * items, order and cursor always describe the same queue. Slicing items alone (the old
 * behaviour) left a full-length order/cursor pointing past the saved items, so a >500
 * queue restored to the wrong track. Oversized queues save a window of play order around
 * the cursor instead, in play order with an identity order.
 */
export function sessionQueueWindow(
  queue: { items: QueueItem[]; order: number[]; cursor: number },
  max = MAX_QUEUE_ITEMS,
): { items: QueueItem[]; order: number[]; cursor: number } {
  if (queue.items.length <= max || queue.order.length !== queue.items.length || max <= 0) {
    return { items: queue.items, order: queue.order, cursor: queue.cursor };
  }
  const orderPosition = queue.cursor >= 0 ? Math.min(queue.cursor, queue.order.length - 1) : 0;
  const start = Math.min(Math.max(0, orderPosition - Math.floor(max / 2)), queue.order.length - max);
  const items = queue.order
    .slice(start, start + max)
    .map((itemIndex) => queue.items[itemIndex])
    .filter((item): item is QueueItem => item !== undefined);
  return {
    items,
    order: items.map((_, index) => index),
    cursor: queue.cursor >= 0 ? Math.max(0, orderPosition - start) : -1,
  };
}

function snapshot(): SessionData {
  const player = usePlayerStore.getState();
  const queue = useQueueStore.getState();
  const view = useUiStore.getState().view;
  const engine = getPlayerEngine();
  const settings = engine?.readSettings() ?? null;
  const savedQueue = sessionQueueWindow(queue);
  return {
    version: 1,
    view: view.kind === "search" || view.kind === "nowplaying" ? null : view,
    scroll: { ...scrollMemory },
    settings: {
      volume: settings?.volume ?? player.volume,
      muted: settings?.muted ?? player.muted,
      eqEnabled: settings?.eqEnabled ?? player.eqEnabled,
      eqGainsDb: [...(settings?.eqGainsDb ?? DEFAULT_SETTINGS.eqGainsDb)],
      crossfadeMs: settings?.crossfadeMs ?? player.crossfadeMs,
      replayGain: settings?.replayGain ?? DEFAULT_SETTINGS.replayGain,
      shuffle: player.shuffle,
      repeat: player.repeat,
    },
    queue: savedQueue.items,
    order: savedQueue.order,
    cursor: savedQueue.cursor,
    positionMs: Math.round(player.positionMs),
  };
}

/** Writes the current session immediately (also used on `beforeunload`). */
export function flushSession(): void {
  if (writeTimer !== null) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  try {
    const data = snapshot();
    cached = data;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Storage can be unavailable (private mode, quota); restore is best-effort by design.
  }
}

export function scheduleSessionSave(): void {
  if (writeTimer !== null) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    flushSession();
  }, WRITE_INTERVAL_MS);
}

/**
 * Mirrors the stores into the session file. Playback position changes continuously, so the
 * write itself is what is throttled — the snapshot is always taken at flush time.
 */
export function attachSessionPersistence(): () => void {
  const unsubscribePlayer = usePlayerStore.subscribe(scheduleSessionSave);
  const unsubscribeQueue = useQueueStore.subscribe(scheduleSessionSave);
  const unsubscribeView = useUiStore.subscribe(scheduleSessionSave);
  const onBeforeUnload = (): void => flushSession();
  window.addEventListener("beforeunload", onBeforeUnload);
  return () => {
    unsubscribePlayer();
    unsubscribeQueue();
    unsubscribeView();
    window.removeEventListener("beforeunload", onBeforeUnload);
    flushSession();
  };
}
