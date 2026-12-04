import { create } from "zustand";

/**
 * Behavioural playback preferences that are not engine settings: how far the arrow keys seek
 * and which audio output to use. Kept tiny and separate so the keyboard layer and the boot
 * wiring can read them without subscribing.
 */

export interface PlaybackPrefs {
  seekStepMs: number;
  longSeekStepMs: number;
  /** `outputDeviceId` from `enumerateDevices()`; null means the system default. */
  outputDeviceId: string | null;
}

export const SEEK_STEPS = [5_000, 10_000, 15_000] as const;
export const LONG_SEEK_STEPS = [30_000, 60_000] as const;

export const DEFAULT_PLAYBACK_PREFS: PlaybackPrefs = {
  seekStepMs: 5_000,
  longSeekStepMs: 30_000,
  outputDeviceId: null,
};

const STORAGE_KEY = "zylph.playback.v1";

export function loadPlaybackPrefs(): PlaybackPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_PLAYBACK_PREFS;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_PLAYBACK_PREFS;
    const record = parsed as Record<string, unknown>;
    return {
      seekStepMs: (SEEK_STEPS as readonly number[]).includes(record.seekStepMs as number)
        ? (record.seekStepMs as number)
        : DEFAULT_PLAYBACK_PREFS.seekStepMs,
      longSeekStepMs: (LONG_SEEK_STEPS as readonly number[]).includes(record.longSeekStepMs as number)
        ? (record.longSeekStepMs as number)
        : DEFAULT_PLAYBACK_PREFS.longSeekStepMs,
      outputDeviceId:
        typeof record.outputDeviceId === "string" ? record.outputDeviceId : DEFAULT_PLAYBACK_PREFS.outputDeviceId,
    };
  } catch {
    return DEFAULT_PLAYBACK_PREFS;
  }
}

function persist(prefs: PlaybackPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Preference only.
  }
}

interface PlaybackPrefsState extends PlaybackPrefs {
  setSeekStep(ms: number): void;
  setLongSeekStep(ms: number): void;
  /** Persists the chosen output; null means the system default (the engine is not called here). */
  setOutputDevice(deviceId: string | null): void;
  reset(): void;
}

export const usePlaybackPrefs = create<PlaybackPrefsState>((set, get) => {
  const initial = loadPlaybackPrefs();
  return {
    ...initial,
    setSeekStep: (seekStepMs) => {
      persist({ ...get(), seekStepMs });
      set({ seekStepMs });
    },
    setLongSeekStep: (longSeekStepMs) => {
      persist({ ...get(), longSeekStepMs });
      set({ longSeekStepMs });
    },
    setOutputDevice: (outputDeviceId) => {
      persist({ ...get(), outputDeviceId });
      set({ outputDeviceId });
    },
    reset: () => {
      persist(DEFAULT_PLAYBACK_PREFS);
      set({ ...DEFAULT_PLAYBACK_PREFS });
    },
  };
});
