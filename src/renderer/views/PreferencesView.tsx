import { useEffect, useRef, useState } from "react";
import type { AppInfo } from "../../shared/ipc";
import {
  SYSTEM_DEFAULT_DEVICE_ID,
  listOutputDevices,
  resolveSavedDeviceId,
  type OutputDevice,
} from "../audio/devices";
import type { ReplayGainMode } from "../audio/types";
import { ipc } from "../ipc/client";
import { count, formatBytes, formatSpan } from "../lib/format";
import {
  ACCENTS,
  DENSITIES,
  INTENSITIES,
  PLAYING_EMPHASIS,
  THEMES,
  useAppearance,
  type AccentId,
  type DensityId,
  type PlayingEmphasis,
  type ThemeId,
} from "../stores/appearanceStore";
import { useLibraryPrefs } from "../stores/libraryPrefs";
import { useLibrary } from "../stores/libraryStore";
import { useWelcome } from "../stores/welcomeStore";
import { LONG_SEEK_STEPS, SEEK_STEPS, usePlaybackPrefs } from "../stores/playbackPrefs";
import { usePlayerStore } from "../stores/playerStore";
import { useUiStore, type PreferencesSection } from "../stores/uiStore";

/**
 * Preferences (app menu → Preferences, ⌘,).
 *
 * A settings screen is a promise: everything here is a real preference that changes behaviour
 * immediately and is remembered. Sections follow the questions people actually ask — how do I
 * want it to look, how does it sound, where is my music, how do I drive it, what is this.
 * Folder *management* is deliberately elsewhere (the Folders screen): this page only links to it.
 *
 * Appearance is stored separately from the playback session, so resetting a session cannot undo
 * a theme, and a theme change never needs a restart.
 */

const SECTIONS: ReadonlyArray<{ id: PreferencesSection; label: string; keywords: string }> = [
  { id: "appearance", label: "Appearance", keywords: "theme colour color accent intensity corners radius rail width contrast artwork player bar playing row animations motion" },
  { id: "playback", label: "Playback", keywords: "crossfade replaygain equalizer eq audio" },
  { id: "library", label: "Library", keywords: "columns year plays added duration artwork figures numerals density sort default folders index" },
  { id: "keyboard", label: "Keyboard", keywords: "shortcuts keys bindings" },
  { id: "about", label: "About", keywords: "version electron platform fonts" },
];

const SHORTCUTS: ReadonlyArray<{ keys: string[]; action: string }> = [
  { keys: ["Space"], action: "Play or pause (when no control is focused)" },
  { keys: ["←", "→"], action: "Seek by the configured step (⇧ for the long step)" },
  { keys: ["↑", "↓"], action: "Volume by 5%" },
  { keys: ["J", "K"], action: "Next / previous track" },
  { keys: ["M"], action: "Mute" },
  { keys: ["Q", "E"], action: "Immersive view: queue / audio inspector" },
  { keys: ["F"], action: "Toggle the immersive view" },
  { keys: ["G", "T"], action: "Go to all tracks (press in sequence)" },
  { keys: ["G", "A"], action: "Go to albums (press in sequence)" },
  { keys: ["G", "L"], action: "Go to Loved (press in sequence)" },
  { keys: ["G", "F"], action: "Go to Folders (press in sequence)" },
  { keys: ["G", "R"], action: "Go to Recently played (press in sequence)" },
  { keys: ["⌘K"], action: "Focus search" },
  { keys: ["/"], action: "Focus search (when not typing)" },
  { keys: ["⌘,"], action: "Open Preferences" },
  { keys: ["⌘←"], action: "Back" },
  { keys: ["Esc"], action: "Close an overlay or clear search" },
];

const REPLAY_OPTIONS: ReadonlyArray<{ id: ReplayGainMode; label: string }> = [
  { id: "off", label: "Off" },
  { id: "track", label: "Track" },
  { id: "album", label: "Album" },
];

export const PREF_CSS = `
  .prefs { flex: 1; min-height: 0; display: flex; gap: var(--s-10); padding: 0 var(--gutter) var(--s-10); }
  .prefs-nav {
    flex: none; width: 188px; display: flex; flex-direction: column; gap: 1px;
    padding-top: var(--s-2);
  }
  .prefs-nav button {
    text-align: left; background: none; border: 0; color: var(--paper-3);
    font: inherit; font-size: var(--t-13); padding: 7px var(--s-3); border-radius: var(--r-4);
    cursor: pointer; transition: color var(--dur-hover) var(--ease), background var(--dur-hover) var(--ease);
  }
  .prefs-nav button:hover { color: var(--paper); background: var(--hover); }
  .prefs-nav button.is-on { color: var(--paper); background: var(--selected); }
  .prefs-pane {
    flex: 1 1 0; min-width: 0; max-width: 660px; overflow-y: auto; padding: var(--s-2) 0 var(--s-8);
  }
  .prefs-pane > section { animation: prefs-in var(--dur-panel) var(--ease-out) both; }
  .prefs-search { display: block; padding: var(--s-2) 0 var(--s-2); }
  .prefs-search input {
    width: 100%; height: 30px; padding: 0 10px;
    background: var(--raise); border: 1px solid var(--rule); border-radius: var(--r-4);
    color: var(--paper); font: inherit; font-size: var(--t-12);
  }
  .prefs-search input::placeholder { color: var(--paper-4); }
  .prefs-search input:focus-visible { outline: 2px solid var(--amber-hi); outline-offset: 1px; }
  .prefs-no-results { padding: 6px 10px; font-size: var(--t-12); color: var(--paper-3); }
  .pref-row--tight { padding: 5px 0; }
  .pref-row--tight + .pref-row { border-top: 0; }
  .pref-select {
    background: var(--raise); border: 1px solid var(--rule); border-radius: var(--r-4);
    color: var(--paper); font: inherit; font-size: var(--t-12); padding: 6px 8px;
  }
  .visually-hidden {
    position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; border: 0;
  }
  @keyframes prefs-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
  .pref-block { padding: var(--s-6) 0; border-top: 1px solid var(--rule-soft); }
  .pref-block:first-of-type { border-top: 0; padding-top: 0; }
  .pref-block h2 { margin: 0 0 4px; font-size: var(--t-17); font-weight: 540; letter-spacing: -0.01em; color: var(--paper); }
  .pref-desc { margin: 0 0 var(--s-4); font-size: var(--t-13); color: var(--paper-3); letter-spacing: -0.004em; max-width: 58ch; }
  .pref-choices { display: flex; gap: var(--s-2); flex-wrap: wrap; }
  .pref-choice {
    flex: 1 1 150px; min-width: 140px; text-align: left; background: var(--raise);
    border: 1px solid var(--rule); border-radius: var(--r-6); padding: var(--s-3) var(--s-4);
    color: var(--paper-2); font: inherit; cursor: pointer;
    transition: border-color var(--dur-hover) var(--ease), background var(--dur-hover) var(--ease), color var(--dur-hover) var(--ease);
  }
  .pref-choice:hover { border-color: var(--rule-strong); color: var(--paper); }
  .pref-choice.is-on { border-color: var(--amber-line); background: var(--raise-2); color: var(--paper); }
  .pref-choice b { display: block; font-size: var(--t-13); font-weight: 540; }
  .pref-choice span { display: block; margin-top: 3px; font-size: var(--t-12); color: var(--paper-3); }
  .seg { display: inline-flex; border: 1px solid var(--rule); border-radius: var(--r-6); overflow: hidden; }
  .seg button {
    background: none; border: 0; color: var(--paper-3); font: inherit; font-size: var(--t-12);
    padding: 6px 14px; cursor: pointer; transition: color var(--dur-hover) var(--ease), background var(--dur-hover) var(--ease);
  }
  .seg button + button { border-left: 1px solid var(--rule); }
  .seg button:hover { color: var(--paper); }
  .seg button.is-on { background: var(--raise-2); color: var(--paper); }
  .swatches { display: flex; gap: var(--s-3); flex-wrap: wrap; }
  .swatch {
    display: flex; align-items: center; gap: 8px; background: none; border: 0; cursor: pointer;
    color: var(--paper-3); font: inherit; font-size: var(--t-12); padding: 4px 6px; border-radius: var(--r-4);
    transition: color var(--dur-hover) var(--ease), background var(--dur-hover) var(--ease);
  }
  .swatch:hover { color: var(--paper); background: var(--hover); }
  .swatch.is-on { color: var(--paper); }
  .swatch i { width: 14px; height: 14px; border-radius: 50%; display: block; box-shadow: inset 0 0 0 1px rgba(0,0,0,.35); }
  .swatch.is-on i { box-shadow: 0 0 0 2px var(--app), 0 0 0 3.5px var(--amber); }
  .pref-row { display: flex; align-items: center; justify-content: space-between; gap: var(--s-6); padding: var(--s-3) 0; }
  .pref-row + .pref-row { border-top: 1px solid var(--rule-soft); }
  .pref-row b { font-size: var(--t-13); font-weight: 500; color: var(--paper); display: block; }
  .pref-row span { font-size: var(--t-12); color: var(--paper-3); display: block; margin-top: 2px; max-width: 52ch; }
  .switch {
    flex: none; width: 36px; height: 20px; border-radius: var(--r-full); border: 1px solid var(--rule-strong);
    background: var(--raise); position: relative; cursor: pointer; padding: 0;
    transition: background var(--dur-hover) var(--ease), border-color var(--dur-hover) var(--ease);
  }
  .switch::after {
    content: ""; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%;
    background: var(--paper-2); transition: transform var(--dur-hover) var(--ease), background var(--dur-hover) var(--ease);
  }
  .switch[aria-checked="true"] { background: var(--amber-line); border-color: var(--amber-line); }
  .switch[aria-checked="true"]::after { transform: translateX(16px); background: var(--paper); }
  .pref-range { width: 100%; max-width: 420px; accent-color: var(--amber); }
  .pref-figure { font-family: var(--font-mono); font-size: var(--t-12); color: var(--paper-2); }
  .pref-kbd { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  kbd {
    font-family: var(--font-mono); font-size: var(--t-11); line-height: 1; color: var(--paper-2);
    background: var(--raise); border: 1px solid var(--rule); border-bottom-color: var(--rule-strong);
    border-radius: var(--r-4); padding: 4px 6px; min-width: 20px; text-align: center;
  }
  .pref-actions { display: flex; gap: var(--s-2); margin-top: var(--s-4); flex-wrap: wrap; }
`;

/**
 * A radiogroup with the keyboard behaviour screen readers and power users expect: one tab
 * stop, arrows move between options and select as they go, Home/End jump to the ends.
 * The visual language differs per group (cards, swatches, segments); the semantics do not.
 */
function ChoiceGroup<T extends string, O extends { id: T }>({
  label,
  value,
  options,
  onChange,
  className,
  itemClass,
  checkedClass,
  renderOption,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<O>;
  onChange: (next: T) => void;
  className: string;
  itemClass?: string;
  checkedClass: string;
  renderOption: (option: O, checked: boolean) => React.ReactNode;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = options.findIndex((option) => option.id === value);
    let next: number | null = null;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = (index + 1) % options.length;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft")
      next = (index - 1 + options.length) % options.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    if (next === null) return;
    event.preventDefault();
    const option = options[next];
    if (option !== undefined) onChange(option.id);
    refs.current[next]?.focus();
  };
  return (
    <div className={className} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((option, index) => {
        const checked = option.id === value;
        return (
          <button
            key={option.id}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            className={itemClass === undefined ? (checked ? "is-on" : undefined) : checked ? `${itemClass} ${checkedClass}` : itemClass}
            onClick={() => onChange(option.id)}
          >
            {renderOption(option, checked)}
          </button>
        );
      })}
    </div>
  );
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      onClick={() => onChange(!checked)}
    />
  );
}

export function PreferencesView() {
  const section = useUiStore((state) => state.preferencesSection);
  const setSection = useUiStore((state) => state.openPreferences);
  const navigate = useUiStore((state) => state.navigate);
  const stats = useLibrary((state) => state.stats);
  const crossfadeMs = usePlayerStore((state) => state.crossfadeMs);
  const replayGain = usePlayerStore((state) => state.replayGain);
  const eqEnabled = usePlayerStore((state) => state.eqEnabled);
  const setCrossfadeMs = usePlayerStore((state) => state.setCrossfadeMs);
  const setReplayGain = usePlayerStore((state) => state.setReplayGain);
  const setEqEnabled = usePlayerStore((state) => state.setEqEnabled);
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [settingsQuery, setSettingsQuery] = useState("");
  const [devices, setDevices] = useState<OutputDevice[]>([]);
  const [error, setError] = useState<string | null>(null);
  const appearance = useAppearance();
  const columns = useLibraryPrefs((state) => state.columns);
  const setColumn = useLibraryPrefs((state) => state.setColumn);
  const defaultSort = useLibraryPrefs((state) => state.defaultSort);
  const setDefaultSort = useLibraryPrefs((state) => state.setDefaultSort);
  const setSortField = useLibrary((state) => state.setSortField);
  const toggleSortDirection = useLibrary((state) => state.toggleSortDirection);
  const librarySort = useLibrary((state) => state.sort);
  const seekStepMs = usePlaybackPrefs((state) => state.seekStepMs);
  const longSeekStepMs = usePlaybackPrefs((state) => state.longSeekStepMs);
  const setSeekStep = usePlaybackPrefs((state) => state.setSeekStep);
  const setLongSeekStep = usePlaybackPrefs((state) => state.setLongSeekStep);
  const outputDeviceId = usePlaybackPrefs((state) => state.outputDeviceId);
  const setOutputDevicePref = usePlaybackPrefs((state) => state.setOutputDevice);

  useEffect(() => {
    let alive = true;
    void ipc.app.info().then((value) => {
      if (alive) setInfo(value);
    });
    return () => {
      alive = false;
    };
  }, []);

  // Output devices can appear and disappear while Preferences is open (headphones plugged
  // in); `devicechange` keeps the select honest. Chromium only reveals labels after media
  // permission, so listOutputDevices supplies an "Output N" fallback.
  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (mediaDevices === undefined || typeof mediaDevices.enumerateDevices !== "function") return;
    let alive = true;
    const refresh = (): void => {
      void mediaDevices
        .enumerateDevices()
        .then((listed) => {
          if (!alive) return;
          setDevices(listOutputDevices(listed, usePlaybackPrefs.getState().outputDeviceId));
        })
        .catch(() => {
          if (alive) setDevices([]);
        });
    };
    refresh();
    mediaDevices.addEventListener("devicechange", refresh);
    return () => {
      alive = false;
      mediaDevices.removeEventListener("devicechange", refresh);
    };
  }, []);

  const normalizedQuery = settingsQuery.trim().toLowerCase();
  const visibleSections =
    normalizedQuery === ""
      ? SECTIONS
      : SECTIONS.filter(
          (entry) =>
            entry.label.toLowerCase().includes(normalizedQuery) ||
            entry.keywords.includes(normalizedQuery),
        );

  const outputDeviceSelectionAvailable =
    typeof navigator.mediaDevices?.enumerateDevices === "function";
  const resolvedOutputDeviceId =
    resolveSavedDeviceId(outputDeviceId, devices) ?? SYSTEM_DEFAULT_DEVICE_ID;

  return (
    <main className="stage">
      <style>{PREF_CSS}</style>
      <div className="page-head">
        <div>
          <div className="eyebrow">Zylph</div>
          <h1 className="page-title">Preferences</h1>
          <div className="page-meta">
            <span>Changes save as you make them</span>
          </div>
        </div>
      </div>

      <div className="prefs">
        <nav className="prefs-nav" aria-label="Preferences sections">
          <label className="prefs-search">
            <span className="visually-hidden">Search settings</span>
            <input
              type="search"
              value={settingsQuery}
              placeholder="Search settings"
              aria-label="Search settings"
              onChange={(event) => setSettingsQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                const first = visibleSections[0];
                if (first !== undefined) setSection(first.id);
              }}
            />
          </label>
          {visibleSections.length === 0 ? (
            <p className="prefs-no-results">No settings match</p>
          ) : null}
          {visibleSections.map((entry) => (
            <button
              key={entry.id}
              className={section === entry.id ? "is-on" : undefined}
              aria-current={section === entry.id ? "page" : undefined}
              onClick={() => setSection(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </nav>

        <div className="prefs-pane" key={section}>
          {section === "appearance" ? (
            <section aria-labelledby="pref-appearance">
              <div className="pref-block">
                <h2 id="pref-appearance">Theme</h2>
                <p className="pref-desc">The same design in different light. Structure never changes.</p>
                <ChoiceGroup
                  label="Theme"
                  value={appearance.theme}
                  options={THEMES}
                  className="pref-choices"
                  itemClass="pref-choice"
                  checkedClass="is-on"
                  onChange={(theme) => appearance.setTheme(theme as ThemeId)}
                  renderOption={(theme) => (
                    <>
                      <b>{theme.label}</b>
                      <span>{theme.detail}</span>
                    </>
                  )}
                />
              </div>

              <div className="pref-block">
                <h2>Accent</h2>
                <p className="pref-desc">One colour, used only to say “this is the state”: playing, selected, enabled.</p>
                <ChoiceGroup
                  label="Accent colour"
                  value={appearance.accent}
                  options={ACCENTS}
                  className="swatches"
                  itemClass="swatch"
                  checkedClass="is-on"
                  onChange={(accent) => appearance.setAccent(accent as AccentId)}
                  renderOption={(accent) => (
                    <>
                      <SwatchDot accent={accent.id as AccentId} />
                      {accent.label}
                    </>
                  )}
                />
              </div>

              <div className="pref-block">
                <h2>Density</h2>
                <p className="pref-desc">How many rows fit on screen at once.</p>
                <ChoiceGroup
                  label="Density"
                  value={appearance.density}
                  options={DENSITIES}
                  className="seg"
                  checkedClass="is-on"
                  onChange={(density) => appearance.setDensity(density as DensityId)}
                  renderOption={(option) => option.label}
                />
              </div>

              <div className="pref-block">
                <div className="pref-row">
                  <div>
                    <b>Animations</b>
                    <span>
                      Short transitions between views, menus and rows. The system reduced-motion
                      setting is honoured even when this is on.
                    </span>
                  </div>
                  <Switch checked={appearance.motion} label="Animations" onChange={appearance.setMotion} />
                </div>
              </div>

              <div className="pref-block">
                <h2>Accent presence</h2>
                <p className="pref-desc">How much of the accent appears. The hue comes from Accent above.</p>
                <ChoiceGroup
                  label="Accent intensity"
                  value={appearance.accentIntensity}
                  options={INTENSITIES}
                  className="seg"
                  checkedClass="is-on"
                  onChange={appearance.setAccentIntensity}
                  renderOption={(option) => option.label}
                />
              </div>

              <div className="pref-block">
                <h2>Reading comfort</h2>
                <div className="pref-row">
                  <div>
                    <b>High contrast text</b>
                    <span>Lifts muted labels and strengthens hairlines one step.</span>
                  </div>
                  <Switch
                    checked={appearance.highContrast}
                    label="High contrast text"
                    onChange={appearance.setHighContrast}
                  />
                </div>
                <div className="pref-row">
                  <div>
                    <b>Artwork in the player bar</b>
                    <span>Turn off for a titles-only transport, useful in small windows.</span>
                  </div>
                  <Switch
                    checked={appearance.playerBarArt}
                    label="Artwork in the player bar"
                    onChange={appearance.setPlayerBarArt}
                  />
                </div>
              </div>

              <div className="pref-block">
                <h2>Playing row</h2>
                <p className="pref-desc">How the current track is marked in a list.</p>
                <ChoiceGroup
                  label="Playing row emphasis"
                  value={appearance.playingEmphasis}
                  options={PLAYING_EMPHASIS}
                  className="seg"
                  checkedClass="is-on"
                  onChange={(value) => appearance.setPlayingEmphasis(value as PlayingEmphasis)}
                  renderOption={(option) => option.label}
                />
              </div>

              <div className="pref-block">
                <div className="pref-actions">
                  <button className="btn btn-ghost" onClick={appearance.reset}>
                    Reset appearance to defaults
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {section === "playback" ? (
            <section aria-labelledby="pref-playback">
              <div className="pref-block">
                <h2 id="pref-playback">Crossfade</h2>
                <p className="pref-desc">
                  Overlaps the end of one track with the start of the next. At zero, Zylph uses a
                  180 ms masked seam instead — gapless by default.
                </p>
                <input
                  className="pref-range"
                  type="range"
                  min={0}
                  max={12_000}
                  step={500}
                  value={crossfadeMs}
                  aria-label="Crossfade duration"
                  onChange={(event) => setCrossfadeMs(Number(event.target.value))}
                />
                <p className="pref-figure" style={{ marginTop: 8 }}>
                  {crossfadeMs === 0 ? "Off — 180 ms masked seam" : `${(crossfadeMs / 1000).toFixed(1)} s`}
                </p>
              </div>

              <div className="pref-block">
                <h2>ReplayGain</h2>
                <p className="pref-desc">Uses the track or album gain tags to keep loudness even.</p>
                <ChoiceGroup
                  label="ReplayGain mode"
                  value={replayGain}
                  options={REPLAY_OPTIONS}
                  className="seg"
                  checkedClass="is-on"
                  onChange={(mode) => setReplayGain(mode)}
                  renderOption={(option) => option.label}
                />
              </div>

              <div className="pref-block">
                <div className="pref-row">
                  <div>
                    <b>Equalizer</b>
                    <span>The 10-band EQ and spectrum live in the immersive view’s audio tab.</span>
                  </div>
                  <Switch checked={eqEnabled} label="Equalizer" onChange={setEqEnabled} />
                </div>
                <div className="pref-actions">
                  <button className="btn btn-ghost" onClick={() => useUiStore.getState().openNowPlaying("audio")}>
                    Open audio inspector
                  </button>
                </div>
              </div>

              <div className="pref-block">
                <h2>Output device</h2>
                <p className="pref-desc">
                  Where Zylph sends sound. System default follows whatever the operating system
                  is using.
                </p>
                <div className="pref-row pref-row--tight">
                  <b>Audio output</b>
                  {outputDeviceSelectionAvailable ? (
                    <select
                      className="pref-select"
                      aria-label="Audio output device"
                      value={resolvedOutputDeviceId}
                      onChange={(event) => {
                        const next = event.target.value;
                        const deviceId = next === SYSTEM_DEFAULT_DEVICE_ID ? null : next;
                        setOutputDevicePref(deviceId);
                        void usePlayerStore
                          .getState()
                          .setOutputDevice(deviceId)
                          .then(() => setError(null))
                          .catch(() =>
                            setError(
                              "Could not switch to that device; the system default is still in use.",
                            ),
                          );
                      }}
                    >
                      <option value={SYSTEM_DEFAULT_DEVICE_ID}>System default</option>
                      {devices.map((device) => (
                        <option key={device.deviceId} value={device.deviceId}>
                          {device.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <select
                      className="pref-select"
                      aria-label="Audio output device"
                      disabled
                      value={SYSTEM_DEFAULT_DEVICE_ID}
                    >
                      <option value={SYSTEM_DEFAULT_DEVICE_ID}>System default</option>
                    </select>
                  )}
                </div>
                {outputDeviceSelectionAvailable ? null : (
                  <p className="pref-desc" style={{ marginTop: 8 }}>
                    Device selection is not available on this system.
                  </p>
                )}
                {error === null ? null : (
                  <p
                    className="pref-desc"
                    role="alert"
                    style={{ color: "var(--danger)", marginTop: 8 }}
                  >
                    {error}
                  </p>
                )}
              </div>

              <div className="pref-block">
                <h2>Seek steps</h2>
                <p className="pref-desc">
                  How far ← and → jump. Hold Shift for the long step.
                </p>
                <div className="pref-row pref-row--tight">
                  <b>Arrow keys</b>
                  <ChoiceGroup
                    label="Seek step"
                    value={String(seekStepMs)}
                    options={SEEK_STEPS.map((ms) => ({ id: String(ms), label: `${ms / 1000} s` }))}
                    className="seg"
                    checkedClass="is-on"
                    onChange={(value) => setSeekStep(Number(value))}
                    renderOption={(option) => option.label}
                  />
                </div>
                <div className="pref-row">
                  <b>Shift + arrows</b>
                  <ChoiceGroup
                    label="Long seek step"
                    value={String(longSeekStepMs)}
                    options={LONG_SEEK_STEPS.map((ms) => ({ id: String(ms), label: `${ms / 1000} s` }))}
                    className="seg"
                    checkedClass="is-on"
                    onChange={(value) => setLongSeekStep(Number(value))}
                    renderOption={(option) => option.label}
                  />
                </div>
                <div className="pref-actions">
                  <button className="btn btn-ghost" onClick={() => usePlaybackPrefs.getState().reset()}>
                    Reset playback to defaults
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {section === "library" ? (
            <section aria-labelledby="pref-library">
              <div className="pref-block">
                <h2 id="pref-library">Columns</h2>
                <p className="pref-desc">
                  Title is always shown. Extra columns become sortable headers in the library.
                </p>
                {(
                  [
                    ["album", "Album"],
                    ["year", "Year"],
                    ["duration", "Duration"],
                    ["plays", "Plays"],
                    ["added", "Added"],
                  ] as const
                ).map(([key, label]) => (
                  <div className="pref-row pref-row--tight" key={key}>
                    <b>{label}</b>
                    <Switch
                      checked={columns[key]}
                      label={`${label} column`}
                      onChange={(visible) => setColumn(key, visible)}
                    />
                  </div>
                ))}
              </div>

              <div className="pref-block">
                <h2>Rows</h2>
                <div className="pref-row">
                  <div>
                    <b>Artwork in rows</b>
                    <span>Turn off for a text-first, denser library.</span>
                  </div>
                  <Switch
                    checked={appearance.artworkRows}
                    label="Artwork in rows"
                    onChange={appearance.setArtworkRows}
                  />
                </div>
              </div>

              <div className="pref-block">
                <h2>Default order</h2>
                <p className="pref-desc">The order the library opens in; also applies now.</p>
                <div className="pref-row pref-row--tight">
                  <b>Sort by</b>
                  <select
                    className="pref-select"
                    aria-label="Default sort field"
                    value={defaultSort.field}
                    onChange={(event) => {
                      const field = event.target.value as typeof defaultSort.field;
                      setDefaultSort(field, defaultSort.dir);
                      void setSortField(field).then(() => {
                        if (useLibrary.getState().sort.dir !== defaultSort.dir) {
                          void toggleSortDirection();
                        }
                      });
                    }}
                  >
                    <option value="addedAt">Recently added</option>
                    <option value="title">Title</option>
                    <option value="artist">Artist</option>
                    <option value="album">Album</option>
                    <option value="lastPlayedAt">Last played</option>
                  </select>
                </div>
                <div className="pref-row">
                  <b>Direction</b>
                  <ChoiceGroup
                    label="Default sort direction"
                    value={defaultSort.dir}
                    options={[
                      { id: "asc" as const, label: "Ascending" },
                      { id: "desc" as const, label: "Descending" },
                    ]}
                    className="seg"
                    checkedClass="is-on"
                    onChange={(dir) => {
                      setDefaultSort(defaultSort.field, dir);
                      if (useLibrary.getState().sort.dir !== dir) void toggleSortDirection();
                    }}
                    renderOption={(option) => option.label}
                  />
                </div>
                <p className="pref-figure" style={{ marginTop: 8 }}>
                  {librarySort.field === "addedAt" ? "Recently added" : librarySort.field} ·{" "}
                  {librarySort.dir === "asc" ? "A → Z" : "Z → A"}
                </p>
              </div>

              <div className="pref-block">
                <h2>Index</h2>
                <p className="pref-desc">
                  Zylph reads the folders you choose and writes only its own index. Audio files are
                  never modified.
                </p>
                <div className="set-stats stack">
                  <div className="srow">
                    <span className="lbl">Tracks</span>
                    <span className="val">{stats ? count(stats.trackCount) : "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Albums</span>
                    <span className="val">{stats ? count(stats.albumCount) : "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Artists</span>
                    <span className="val">{stats ? count(stats.artistCount) : "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Total duration</span>
                    <span className="val">{stats ? formatSpan(stats.totalDurationMs) : "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Index size</span>
                    <span className="val">{stats ? formatBytes(stats.databaseBytes) : "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Index location</span>
                    <span className="val" title={info?.paths?.databaseFile}>
                      {info?.paths?.databaseFile ?? "—"}
                    </span>
                  </div>
                </div>
                <div className="pref-actions">
                  <button className="btn btn-primary" onClick={() => navigate({ kind: "folders" })}>
                    Manage folders
                  </button>
                  <button className="btn btn-ghost" onClick={() => useLibraryPrefs.getState().reset()}>
                    Reset library view
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {section === "keyboard" ? (
            <section aria-labelledby="pref-keyboard">
              <div className="pref-block">
                <h2 id="pref-keyboard">Keyboard</h2>
                <p className="pref-desc">Everything essential is reachable without the mouse.</p>
                <div className="stack">
                  {SHORTCUTS.map((shortcut) => (
                    <div className="srow" key={shortcut.action}>
                      <span className="lbl">{shortcut.action}</span>
                      <span className="pref-kbd">
                        {shortcut.keys.map((key) => (
                          <kbd key={key}>{key}</kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          ) : null}

          {section === "about" ? (
            <section aria-labelledby="pref-about">
              <div className="pref-block">
                <h2 id="pref-about">About</h2>
                <div className="set-wordmark">Zylph</div>
                <p className="pref-desc" style={{ marginTop: 8 }}>
                  A local-first player for the music already on this machine. No account, no
                  network, no telemetry — the library index stays in your profile.
                </p>
                <div className="set-stats stack">
                  <div className="srow">
                    <span className="lbl">Version</span>
                    <span className="val">{info?.version ?? "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Electron</span>
                    <span className="val">{info?.electron ?? "—"}</span>
                  </div>
                  <div className="srow">
                    <span className="lbl">Platform</span>
                    <span className="val">{info?.platform ?? "—"}</span>
                  </div>
                </div>
                <p className="pref-desc" style={{ marginTop: 16 }}>
                  Type: Inter and Inter Display, IBM Plex Mono.
                </p>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ marginTop: 16 }}
                  onClick={() => useWelcome.getState().requestReplay()}
                >
                  Show the welcome screen
                </button>
              </div>
            </section>
          ) : null}
        </div>
      </div>
    </main>
  );
}

function SwatchDot({ accent }: { accent: AccentId }) {
  const colour: Record<AccentId, string> = {
    amber: "#E3A45C",
    clay: "#CD8E6D",
    sage: "#9CB08F",
    sky: "#8FA9BE",
    rose: "#C291A3",
  };
  return <i style={{ background: colour[accent] }} aria-hidden />;
}
