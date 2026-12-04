import { create } from "zustand";

/**
 * Appearance preferences (Preferences → Appearance).
 *
 * Kept separate from the playback session: settings like theme and density belong to the
 * person, not to one listening session, and must survive a profile reset. Applied as data
 * attributes on <html> so the whole design system can respond with plain CSS — no component
 * needs to know which theme is active.
 */

export type ThemeId = "dark" | "oled" | "dusk" | "paper" | "porcelain";
export type AccentId = "amber" | "clay" | "sage" | "sky" | "rose";
export type DensityId = "comfortable" | "compact" | "dense";
export type AccentIntensity = "subtle" | "standard" | "vivid";
export type PlayingEmphasis = "bar" | "tint" | "off";

export interface Appearance {
  theme: ThemeId;
  accent: AccentId;
  accentIntensity: AccentIntensity;
  density: DensityId;
  /** In-app switch for movement; the OS `prefers-reduced-motion` is honoured regardless. */
  motion: boolean;
  highContrast: boolean;
  /** Show the current track's artwork in the player bar. */
  playerBarArt: boolean;
  /** How the playing row announces itself. */
  playingEmphasis: PlayingEmphasis;
  /** Show album art in library rows (off = text-first). */
  artworkRows: boolean;
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: "dark",
  accent: "amber",
  accentIntensity: "standard",
  density: "comfortable",
  motion: true,
  highContrast: false,
  playerBarArt: true,
  playingEmphasis: "bar",
  artworkRows: true,
};

export const DENSITIES: ReadonlyArray<{ id: DensityId; label: string }> = [
  { id: "comfortable", label: "Comfortable" },
  { id: "compact", label: "Compact" },
  { id: "dense", label: "Dense" },
];

export const INTENSITIES: ReadonlyArray<{ id: AccentIntensity; label: string }> = [
  { id: "subtle", label: "Subtle" },
  { id: "standard", label: "Standard" },
  { id: "vivid", label: "Vivid" },
];

export const PLAYING_EMPHASIS: ReadonlyArray<{ id: PlayingEmphasis; label: string }> = [
  { id: "bar", label: "Edge bar" },
  { id: "tint", label: "Row tint" },
  { id: "off", label: "None" },
];

export const THEMES: ReadonlyArray<{ id: ThemeId; label: string; detail: string }> = [
  { id: "dark", label: "Dark", detail: "Warm charcoal, the default" },
  { id: "oled", label: "OLED", detail: "True black for dark rooms" },
  { id: "dusk", label: "Dusk", detail: "Warmer, brown-black" },
  { id: "paper", label: "Paper", detail: "Warm cream, ink on paper" },
  { id: "porcelain", label: "Porcelain", detail: "Neutral near-white" },
];

export const ACCENTS: ReadonlyArray<{ id: AccentId; label: string }> = [
  { id: "amber", label: "Amber" },
  { id: "clay", label: "Clay" },
  { id: "sage", label: "Sage" },
  { id: "sky", label: "Sky" },
  { id: "rose", label: "Rose" },
];

const STORAGE_KEY = "zylph.appearance.v2";

const THEME_IDS: ReadonlyArray<ThemeId> = ["dark", "oled", "dusk", "paper", "porcelain"];
const isTheme = (value: unknown): value is ThemeId =>
  THEME_IDS.includes(value as ThemeId);
const isAccent = (value: unknown): value is AccentId =>
  value === "amber" || value === "clay" || value === "sage" || value === "sky" || value === "rose";
const isDensity = (value: unknown): value is DensityId =>
  value === "comfortable" || value === "compact" || value === "dense";
const isIntensity = (value: unknown): value is AccentIntensity =>
  value === "subtle" || value === "standard" || value === "vivid";
const isPlayingEmphasis = (value: unknown): value is PlayingEmphasis =>
  value === "bar" || value === "tint" || value === "off";

function load(): Appearance {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return DEFAULT_APPEARANCE;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return DEFAULT_APPEARANCE;
    const record = parsed as Record<string, unknown>;
    return {
      theme: isTheme(record.theme) ? record.theme : DEFAULT_APPEARANCE.theme,
      accent: isAccent(record.accent) ? record.accent : DEFAULT_APPEARANCE.accent,
      accentIntensity: isIntensity(record.accentIntensity)
        ? record.accentIntensity
        : DEFAULT_APPEARANCE.accentIntensity,
      density: isDensity(record.density) ? record.density : DEFAULT_APPEARANCE.density,
      motion: typeof record.motion === "boolean" ? record.motion : DEFAULT_APPEARANCE.motion,
      highContrast:
        typeof record.highContrast === "boolean" ? record.highContrast : DEFAULT_APPEARANCE.highContrast,
      playerBarArt:
        typeof record.playerBarArt === "boolean" ? record.playerBarArt : DEFAULT_APPEARANCE.playerBarArt,
      playingEmphasis: isPlayingEmphasis(record.playingEmphasis)
        ? record.playingEmphasis
        : DEFAULT_APPEARANCE.playingEmphasis,
      artworkRows:
        typeof record.artworkRows === "boolean" ? record.artworkRows : DEFAULT_APPEARANCE.artworkRows,
    };
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

function apply(appearance: Appearance): void {
  const root = document.documentElement;
  root.dataset.theme = appearance.theme;
  root.dataset.accent = appearance.accent;
  root.dataset.accentIntensity = appearance.accentIntensity;
  root.dataset.density = appearance.density;
  root.dataset.motion = appearance.motion ? "on" : "off";
  root.dataset.contrast = appearance.highContrast ? "high" : "normal";
  root.dataset.playerArt = appearance.playerBarArt ? "on" : "off";
  root.dataset.playing = appearance.playingEmphasis;
  root.dataset.artworkRows = appearance.artworkRows ? "on" : "off";
  // The native window backdrop lives in the main process; keep it in step with --app so a
  // light theme never reveals a dark rectangle while repainting.
  try {
    const surface = getComputedStyle(root).getPropertyValue("--app").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(surface)) {
      (window as unknown as { zylph?: { window?: { setBackground?: (color: string) => void } } })
        .zylph?.window?.setBackground?.(surface);
    }
  } catch {
    // Sandboxed previews and tests without the bridge simply keep the default backdrop.
  }
}

export interface AppearanceState extends Appearance {
  setTheme(theme: ThemeId): void;
  setAccent(accent: AccentId): void;
  setAccentIntensity(value: AccentIntensity): void;
  setDensity(density: DensityId): void;
  setMotion(motion: boolean): void;
  setHighContrast(value: boolean): void;
  setPlayerBarArt(value: boolean): void;
  setPlayingEmphasis(value: PlayingEmphasis): void;
  setArtworkRows(value: boolean): void;
  /** Back to the designed defaults (appearance only). */
  reset(): void;
}

const persist = (appearance: Appearance): void => {
  apply(appearance);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appearance));
  } catch {
    // A blocked storage write must not break the UI; the choice still applies this session.
  }
};

export const useAppearance = create<AppearanceState>((set, get) => {
  const initial = load();
  const update = <K extends keyof Appearance>(key: K, value: Appearance[K]): void => {
    persist({ ...get(), [key]: value });
    set({ [key]: value } as Pick<AppearanceState, K>);
  };
  return {
    ...initial,
    setTheme: (theme) => {
      persist({ ...get(), theme });
      set({ theme });
    },
    setAccentIntensity: (accentIntensity) => update("accentIntensity", accentIntensity),
    setHighContrast: (highContrast) => update("highContrast", highContrast),
    setPlayerBarArt: (playerBarArt) => update("playerBarArt", playerBarArt),
    setPlayingEmphasis: (playingEmphasis) => update("playingEmphasis", playingEmphasis),
    setArtworkRows: (artworkRows) => update("artworkRows", artworkRows),
    reset: () => {
      persist(DEFAULT_APPEARANCE);
      set({ ...DEFAULT_APPEARANCE });
    },
    setAccent: (accent) => {
      persist({ ...get(), accent });
      set({ accent });
    },
    setDensity: (density) => {
      persist({ ...get(), density });
      set({ density });
    },
    setMotion: (motion) => {
      persist({ ...get(), motion });
      set({ motion });
    },
  };
});

/** Applies the stored appearance during boot, before first paint of the shell. */
export function initAppearance(): void {
  apply(load());
}
