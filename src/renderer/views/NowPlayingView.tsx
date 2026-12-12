import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BrandMark } from "../components/BrandMark";
import { Cover } from "../components/Cover";
import { Marquee } from "../components/Marquee";
import { EQ_PRESETS, FLAT_EQ_GAINS, presetNameFor } from "../audio/eqPresets";
import type { ReplayGainMode } from "../audio/types";
import type { LyricLine } from "../../shared/types/lyrics";
import { useSliderDrag } from "../hooks/useSliderDrag";
import { useSmoothPosition } from "../hooks/useSmoothPosition";
import { ipc } from "../ipc/client";
import { formatTime } from "../lib/format";
import { getPlayerEngine, usePlayerStore } from "../stores/playerStore";
import { loadPlaybackPrefs } from "../stores/playbackPrefs";
import { useQueueStore } from "../stores/queueStore";
import { useUiStore } from "../stores/uiStore";

/**
 * Immersive now-playing view.
 *
 * Everything on it is real: the spectrum reads the engine's analyser, the EQ bands drive
 * `setEqGain`, the queue tab reads the engine's queue mirror, and the transport calls the
 * same store actions as the player bar. No fake waveform: the design's waveform seek was a
 * reference device, so the seek is an honest line and the spectrum carries the visual weight.
 */

const EQ_FREQS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const SPECTRUM_BARS = 64;

function Icon({ id, size }: { id: string; size?: string }) {
  return (
    <svg className={size ?? "icon"}>
      <use href={`#${id}`} />
    </svg>
  );
}

/** Live magnitude bars straight from the engine's AnalyserNode. */
function Spectrum() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playing = usePlayerStore((state) => state.status === "playing");
  const [reducedMotion, setReducedMotion] = useState(false);

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = (): void => setReducedMotion(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!playing) return;
    const container = containerRef.current;
    let frame = 0;
    const data = new Uint8Array(SPECTRUM_BARS);
    const paint = (magnitudes: Uint8Array | null): void => {
      const bars = container?.children;
      if (!bars) return;
      for (let index = 0; index < bars.length; index += 1) {
        const value = magnitudes?.[index] ?? 0;
        (bars[index] as HTMLElement).style.height = `${3 + (value / 255) * 44}px`;
      }
    };
    const draw = (): void => {
      const engine = getPlayerEngine();
      paint(engine?.readAnalyser(data) ?? null);
      frame = requestAnimationFrame(draw);
    };
    if (reducedMotion) {
      // Reduced motion freezes the visualiser into one static histogram, not a loop.
      paint(getPlayerEngine()?.readAnalyser(data) ?? null);
      return;
    }
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      // Idle bars are a single flat row, not a frozen spectrum from the last frame.
      const bars = container?.children;
      if (bars) {
        for (const bar of Array.from(bars)) (bar as HTMLElement).style.height = "3px";
      }
    };
  }, [playing, reducedMotion]);

  return (
    <div className="np-spectrum" ref={containerRef} aria-hidden>
      {Array.from({ length: SPECTRUM_BARS }, (_, index) => (
        <i key={index} />
      ))}
    </div>
  );
}

/** One EQ band: a hairline rail, an amber fill, a draggable knob. Keyboard operable. */
function EqSlider({
  frequency,
  gainDb,
  onChange,
}: {
  frequency: string;
  gainDb: number;
  onChange: (value: number) => void;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const fraction = (gainDb + 12) / 24; // 0..1 from the bottom

  const fromPointer = (clientY: number): void => {
    const rail = railRef.current;
    if (!rail) return;
    const rect = rail.getBoundingClientRect();
    const ratio = 1 - (clientY - rect.top) / rect.height;
    const value = Math.round((Math.min(1, Math.max(0, ratio)) * 24 - 12) * 2) / 2;
    onChange(value);
  };

  return (
    <div
      className="np-eq-band"
      role="slider"
      tabIndex={0}
      aria-label={`${frequency} hertz gain`}
      aria-valuemin={-12}
      aria-valuemax={12}
      aria-valuenow={gainDb}
      aria-valuetext={`${gainDb > 0 ? "+" : ""}${gainDb} dB`}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        fromPointer(event.clientY);
      }}
      onPointerMove={(event) => {
        if (event.buttons === 1) fromPointer(event.clientY);
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp" || event.key === "ArrowRight") {
          event.preventDefault();
          onChange(Math.min(12, gainDb + 0.5));
        } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
          event.preventDefault();
          onChange(Math.max(-12, gainDb - 0.5));
        } else if (event.key === "Home") {
          event.preventDefault();
          onChange(0);
        }
      }}
    >
      <div className="np-eq-rail" ref={railRef}>
        <i className="np-eq-fill" style={{ height: `${fraction * 100}%` }} />
        <span className="np-eq-knob" style={{ bottom: `${fraction * 100}%` }} />
      </div>
      <span className="np-eq-label">{frequency}</span>
    </div>
  );
}

function Equalizer() {
  // Seed from the engine, never from a hard-coded Flat: the curve survives session restore,
  // so opening the inspector must show the curve that is actually applied. Showing Flat and
  // then dragging one band would silently overwrite a saved preset.
  const [gains, setGains] = useState<number[]>(() => [
    ...(getPlayerEngine()?.readSettings().eqGainsDb ?? FLAT_EQ_GAINS),
  ]);
  const [preset, setPreset] = useState<string>(() =>
    presetNameFor(getPlayerEngine()?.readSettings().eqGainsDb ?? FLAT_EQ_GAINS),
  );

  const apply = (values: number[], name: string): void => {
    const engine = getPlayerEngine();
    values.forEach((gain, band) => engine?.setEqGain(band, gain));
    setGains(values);
    setPreset(name);
  };

  const setBand = (band: number, value: number): void => {
    const next = gains.map((gain, index) => (index === band ? value : gain));
    apply(next, presetNameFor(next));
  };

  return (
    <div className="np-section">
      <div className="np-section-head">
        <span>Equalizer</span>
        <span className="np-section-value">{preset}</span>
      </div>

      <div className="np-eq">
        {EQ_FREQS.map((frequency, band) => (
          <EqSlider
            key={frequency}
            frequency={frequency}
            gainDb={gains[band] ?? 0}
            onChange={(value) => setBand(band, value)}
          />
        ))}
      </div>

      <div className="np-presets">
        {Object.keys(EQ_PRESETS).map((name) => (
          <button
            key={name}
            className={preset === name ? "chip is-on" : "chip"}
            onClick={() => apply([...(EQ_PRESETS[name] ?? FLAT_EQ_GAINS)], name)}
          >
            {name}
          </button>
        ))}
      </div>

      <div className="np-divider" />

      <div className="np-section">
        <div className="np-section-head">
          <span>Playback</span>
        </div>
        <Crossfade />
        <ReplayGain />
      </div>
    </div>
  );
}

function Crossfade() {
  // The engine snapshot is the truth here too: a crossfade set in Preferences (or restored
  // from the session) must be what this slider shows when the inspector opens.
  const ms = usePlayerStore((state) => state.crossfadeMs);
  const setCrossfadeMs = usePlayerStore((state) => state.setCrossfadeMs);
  return (
    <label className="np-row">
      <span>Crossfade</span>
      <input
        type="range"
        min={0}
        max={12000}
        step={500}
        value={ms}
        aria-label="Crossfade milliseconds"
        onChange={(event) => setCrossfadeMs(Number(event.target.value))}
      />
      <span className="np-row-value">{(ms / 1000).toFixed(1)} s</span>
    </label>
  );
}

function ReplayGain() {
  const mode = usePlayerStore((state) => state.replayGain);
  const setReplayGain = usePlayerStore((state) => state.setReplayGain);
  return (
    <div className="np-row">
      <span>ReplayGain</span>
      <div className="np-presets">
        {(["off", "track", "album"] as const).map((option: ReplayGainMode) => (
          <button
            key={option}
            className={mode === option ? "chip is-on" : "chip"}
            onClick={() => setReplayGain(option)}
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Sidecar lyrics: a `.lrc` next to the file, timed lines highlighted as the track plays. */
type LyricsState =
  | { status: "empty" }
  | { status: "loading" }
  | { status: "ready"; lines: LyricLine[]; fileName: string };

function LyricsPanel() {
  const trackId = usePlayerStore((state) => state.trackId);
  const positionMs = usePlayerStore((state) => state.positionMs);
  const seek = usePlayerStore((state) => state.seek);
  const [state, setState] = useState<LyricsState>({ status: "empty" });
  const cache = useRef<Map<number, { lines: LyricLine[]; fileName: string } | null>>(new Map());
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (trackId === null) {
      setState({ status: "empty" });
      return undefined;
    }
    const cached = cache.current.get(trackId);
    if (cached !== undefined) {
      setState(
        cached === null
          ? { status: "empty" }
          : { status: "ready", lines: cached.lines, fileName: cached.fileName },
      );
      return undefined;
    }
    let alive = true;
    setState({ status: "loading" });
    void ipc
      .lyrics(trackId)
      .then((result) => {
        if (!alive) return;
        const entry = result === null ? null : { lines: result.lines, fileName: result.fileName };
        cache.current.set(trackId, entry);
        setState(
          entry === null
            ? { status: "empty" }
            : { status: "ready", lines: entry.lines, fileName: entry.fileName },
        );
      })
      .catch(() => {
        if (alive) setState({ status: "empty" });
      });
    return () => {
      alive = false;
    };
  }, [trackId]);

  // The active line is the last one whose stamp has passed. 4 Hz is plenty: LRC stamps are
  // hundredths, but a highlighted line lagging <250 ms is invisible to a reader.
  const activeIndex = useMemo(() => {
    if (state.status !== "ready") return -1;
    let active = -1;
    for (let index = 0; index < state.lines.length; index += 1) {
      const line = state.lines[index];
      if (line !== undefined && line.timeMs <= positionMs) active = index;
      else break;
    }
    return active;
  }, [state, positionMs]);

  useEffect(() => {
    if (activeIndex < 0) return;
    const line = listRef.current?.querySelector<HTMLElement>(`[data-line="${activeIndex}"]`);
    if (line === null || line === undefined) return;
    const reduced =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.dataset.motion === "off";
    line.scrollIntoView({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
  }, [activeIndex]);

  const lines = state.status === "ready" ? state.lines : [];
  return (
    <div className="np-section">
      <div className="np-section-head">
        <span>Lyrics</span>
        <span className="np-section-value">
          {state.status === "ready" ? state.fileName : state.status === "loading" ? "Reading…" : "—"}
        </span>
      </div>
      {state.status === "ready" && lines.length > 0 ? (
        <div className="np-lyrics" ref={listRef} role="list" aria-label="Timed lyrics">
          {lines.map((line, index) => (
            <button
              key={`${line.timeMs}-${index}`}
              type="button"
              role="listitem"
              data-line={index}
              className={
                index === activeIndex
                  ? "np-lyrics-line is-active"
                  : index < activeIndex
                    ? "np-lyrics-line is-past"
                    : "np-lyrics-line"
              }
              onClick={() => seek(line.timeMs)}
              data-tip={`Jump to ${formatTime(line.timeMs)}`}
            >
              {line.text === "" ? "\u00a0" : line.text}
            </button>
          ))}
        </div>
      ) : state.status === "loading" ? (
        <p className="np-lyrics-empty">Reading lyrics…</p>
      ) : (
        <p className="np-lyrics-empty">
          {trackId === null
            ? "Play a track to see its lyrics."
            : "No lyrics found. Put a .lrc file with the same name next to the track and it will appear here."}
        </p>
      )}
    </div>
  );
}

/** Screen-local queue editing: three quiet icons that appear on hover / keyboard focus. */
const QUEUE_CSS = `
  .np-queue-item { position: relative; border-radius: var(--r-4); }
  .np-queue-row { padding: 8px 82px 8px 6px; }
  .np-queue-title, .np-queue-meta { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .np-queue-actions {
    position: absolute; top: 50%; right: 2px; transform: translateY(-50%);
    display: flex; align-items: center; gap: 2px;
    opacity: 0; transition: opacity var(--d-fast) var(--ease);
  }
  .np-queue-item:hover .np-queue-actions,
  .np-queue-item:focus-within .np-queue-actions { opacity: 1; }
  .np-queue-act { width: 24px; height: 24px; }
  .np-queue-act .icon { width: 13px; height: 13px; }
  .np-queue-act:focus-visible { outline: 2px solid var(--amber-hi); outline-offset: -2px; }
  .np-queue-act[disabled] { opacity: .35; }
  .np-queue-act[disabled]:hover { background: none; color: var(--paper-3); }
`;

/** Where focus should land after the queue mutates, so editing never drops to <body>. */
type FocusIntent = { kind: "remove" | "jump"; position: number };

function QueuePanel() {
  const items = useQueueStore((state) => state.items);
  const order = useQueueStore((state) => state.order);
  const cursor = useQueueStore((state) => state.cursor);
  const jumpTo = useQueueStore((state) => state.jumpTo);
  const removeAt = useQueueStore((state) => state.removeAt);
  const moveAt = useQueueStore((state) => state.moveAt);
  const clearQueue = useQueueStore((state) => state.clear);
  const removeCurrentItem = useQueueStore((state) => state.removeCurrent);
  const currentTitle = usePlayerStore((state) => state.title);
  const currentArtist = usePlayerStore((state) => state.artistName);
  const [focusIntent, setFocusIntent] = useState<FocusIntent | null>(null);
  const [confirmRemoveCurrent, setConfirmRemoveCurrent] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // "Up next" starts after the playing row. When nothing is playing, the cursor is the row
  // Play will start, so the list starts there (otherwise the next track would be invisible).
  const hasCurrent = cursor >= 0 && currentTitle !== null;
  const basePosition = hasCurrent ? cursor + 1 : Math.max(0, cursor);
  const upcoming = order.slice(basePosition);

  useLayoutEffect(() => {
    if (focusIntent === null) return;
    const root = panelRef.current;
    const buttons =
      root?.querySelectorAll<HTMLButtonElement>(
        focusIntent.kind === "remove" ? ".np-queue-remove" : ".np-queue-row",
      ) ?? [];
    // Clamp: removing the last upcoming row has no successor, so the panel itself takes focus.
    const target = buttons[Math.min(focusIntent.position, buttons.length - 1)];
    if (target) target.focus({ preventScroll: true });
    else root?.focus({ preventScroll: true });
    setFocusIntent(null);
  }, [focusIntent]);

  const jump = (position: number): void => {
    void jumpTo(basePosition + position).then((ok) => {
      // After a jump the row the user was on becomes the playing item and leaves the list;
      // keep the keyboard in the queue at the same visual slot instead of dropping to <body>.
      if (ok) {
        setFocusIntent({ kind: "jump", position: Math.min(position, upcoming.length - 2) });
      }
    });
  };

  const remove = (position: number): void => {
    // The row only exists while it is upcoming, so this can only ever remove an upcoming item.
    if (removeAt(basePosition + position)) {
      setFocusIntent({ kind: "remove", position: Math.min(position, upcoming.length - 2) });
    }
  };

  const removeCurrent = (): void => {
    if (cursor < 0) return;
    removeCurrentItem();
    setConfirmRemoveCurrent(false);
    panelRef.current?.focus({ preventScroll: true });
  };

  const clearAll = (): void => {
    clearQueue();
    setConfirmClear(false);
    panelRef.current?.focus({ preventScroll: true });
  };

  const move = (position: number, delta: -1 | 1): void => {
    const from = basePosition + position;
    const to = from + delta;
    // Moving into the cursor would reorder the playing item; the first row's up button is
    // disabled, and this guard keeps that true even if the queue shifts under a stale click.
    if (hasCurrent && to <= cursor) return;
    if (to < 0) return;
    moveAt(from, to);
  };

  return (
    <div className="np-section" ref={panelRef} tabIndex={-1} role="group" aria-label="Up next queue">
      <style>{QUEUE_CSS}</style>
      <div className="np-section-head np-queue-head">
        <span>Queue</span>
        <span className="np-section-value">{upcoming.length}</span>
        {order.length > 0 ? (
          <button
            type="button"
            className="np-queue-clear"
            data-tip="Clear the queue"
            onClick={() => setConfirmClear(true)}
          >
            Clear
          </button>
        ) : null}
      </div>

      {confirmClear ? (
        <div className="np-queue-confirm" role="alertdialog" aria-label="Clear the queue">
          <p>Clear the queue? Playback stops and the queue is emptied.</p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setConfirmClear(false);
                panelRef.current?.focus({ preventScroll: true });
              }}
            >
              Keep
            </button>
            <button type="button" className="btn btn-danger" onClick={clearAll}>
              Clear queue
            </button>
          </div>
        </div>
      ) : null}

      {cursor >= 0 && currentTitle !== null ? (
        <div className="np-queue-now">
          <span className="np-queue-now-label">Now</span>
          <span className="np-queue-now-text">
            <span className="np-queue-now-title">{currentTitle}</span>
            <span className="np-queue-now-sub">{currentArtist ?? ""}</span>
          </span>
          {confirmRemoveCurrent ? null : (
            <button
              type="button"
              className="icon-btn np-queue-act np-queue-remove-current"
              aria-label={`Remove ${currentTitle} from queue`}
              data-tip="Remove the playing track from the queue"
              onClick={() => setConfirmRemoveCurrent(true)}
            >
              <svg className="icon">
                <use href="#i-close" />
              </svg>
            </button>
          )}
        </div>
      ) : null}

      {confirmRemoveCurrent ? (
        <div className="np-queue-confirm" role="alertdialog" aria-label="Remove playing track">
          <p>Remove the playing track? Its audio stops; the rest of the queue stays.</p>
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setConfirmRemoveCurrent(false);
                panelRef.current?.focus({ preventScroll: true });
              }}
            >
              Keep
            </button>
            <button type="button" className="btn btn-danger" onClick={removeCurrent}>
              Remove
            </button>
          </div>
        </div>
      ) : null}

      {upcoming.length === 0 ? (
        <p className="np-empty">
          {order.length === 0 ? "Nothing queued. Play an album or a playlist." : "Nothing up next."}
        </p>
      ) : (
        <ol className="np-queue">
          {upcoming.map((itemIndex, position) => {
            const item = items[itemIndex];
            if (!item) return null;
            const title = item.title || "Untitled";
            return (
              <li key={`${item.trackId}-${itemIndex}`} className="np-queue-item">
                <button className="np-queue-row" onClick={() => jump(position)}>
                  <span className="np-queue-title">{title}</span>
                  <span className="np-queue-meta">{item.artistName ?? ""}</span>
                </button>
                <div className="np-queue-actions">
                  <button
                    className="icon-btn np-queue-act"
                    aria-label={`Move ${title} up`}
                    data-tip="Move up"
                    disabled={position === 0}
                    onClick={() => move(position, -1)}
                  >
                    <svg className="icon icon-up">
                      <use href="#i-chev-down" />
                    </svg>
                  </button>
                  <button
                    className="icon-btn np-queue-act"
                    aria-label={`Move ${title} down`}
                    data-tip="Move down"
                    disabled={position === upcoming.length - 1}
                    onClick={() => move(position, 1)}
                  >
                    <svg className="icon">
                      <use href="#i-chev-down" />
                    </svg>
                  </button>
                  <button
                    className="icon-btn np-queue-act np-queue-remove"
                    aria-label={`Remove ${title} from queue`}
                    data-tip="Remove from queue"
                    onClick={() => remove(position)}
                  >
                    <svg className="icon">
                      <use href="#i-close" />
                    </svg>
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

export function NowPlayingView() {
  const navigate = useUiStore((state) => state.navigate);
  const tab = useUiStore((state) => state.nowPlayingTab);
  const setTab = useUiStore((state) => state.setNowPlayingTab);

  const status = usePlayerStore((state) => state.status);
  const title = usePlayerStore((state) => state.title);
  const artistName = usePlayerStore((state) => state.artistName);
  const albumTitle = usePlayerStore((state) => state.albumTitle);
  const artId = usePlayerStore((state) => state.artId);
  const trackId = usePlayerStore((state) => state.trackId);
  const durationMs = usePlayerStore((state) => state.durationMs);
  const shuffle = usePlayerStore((state) => state.shuffle);
  const repeat = usePlayerStore((state) => state.repeat);
  const toggle = usePlayerStore((state) => state.toggle);
  const next = usePlayerStore((state) => state.next);
  const previous = usePlayerStore((state) => state.previous);
  const seek = usePlayerStore((state) => state.seek);
  const setShuffle = usePlayerStore((state) => state.setShuffle);
  const cycleRepeat = usePlayerStore((state) => state.cycleRepeat);
  const smoothPosition = useSmoothPosition();

  const playing = status === "playing";
  const ratio = durationMs > 0 ? Math.min(1, Math.max(0, smoothPosition / durationMs)) : 0;

  // The immersive seek is a real slider (drag + keyboard + ARIA), not a click target.
  const seekSlider = useSliderDrag({
    disabled: durationMs <= 0,
    onFraction: (fraction) => seek(Math.round(fraction * durationMs)),
    onWheelStep: (direction) =>
      seek(Math.round(Math.min(durationMs, Math.max(0, smoothPosition + direction * 5_000)))),
  });
  const onSeekKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (durationMs <= 0) return;
    const steps = loadPlaybackPrefs();
    const step = event.shiftKey ? steps.longSeekStepMs : steps.seekStepMs;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      seek(Math.max(0, smoothPosition - step));
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      seek(Math.min(durationMs, smoothPosition + step));
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      seek(0);
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      seek(durationMs);
    }
  };
  const close = (): void => {
    // Return to the surface the overlay was opened from; fall back to the library.
    if (!useUiStore.getState().back()) navigate({ kind: "tracks" });
  };

  const overlayRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // An overlay that lets Tab wander into the library behind it is a keyboard dead end.
    // Trap focus inside, start on the first control, and hand focus back to the opener.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = overlayRef.current;
    if (node === null) return;

    const focusables = (): HTMLElement[] =>
      Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((element) => element.offsetParent !== null);

    focusables()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab") return;
      const list = focusables();
      if (list.length === 0) return;
      const current = document.activeElement as HTMLElement | null;
      const index = current === null ? -1 : list.indexOf(current);
      const step = event.shiftKey ? -1 : 1;
      let next = index === -1 ? 0 : index + step;
      if (next < 0) next = list.length - 1;
      if (next >= list.length) next = 0;
      event.preventDefault();
      list[next]?.focus();
    };

    node.addEventListener("keydown", onKeyDown);
    return () => {
      node.removeEventListener("keydown", onKeyDown);
      if (opener !== null && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <div className="np-overlay" ref={overlayRef}>
      <header className="np-topbar">
        <div className="brand">
          <BrandMark />
          <span className="brand-word">Zylph</span>
        </div>
        <div className="np-crumb">{albumTitle ?? "Now playing"}</div>
        <button className="wb" aria-label="Close now playing" data-tip="Close (Esc)" onClick={close}>
          <Icon id="i-collapse" />
        </button>
      </header>

      <div className="np-layout">
        <section className="np-stage">
          <Cover
            key={trackId ?? 0}
            artId={artId}
            seedId={trackId ?? 0}
            className="np-cover np-art-swap"
          />

          <Marquee as="h1" className="np-title" text={title ?? "Nothing playing"} />
          <Marquee
            className="np-artist"
            text={`${artistName ?? ""}${albumTitle ? ` · ${albumTitle}` : ""}`}
          />

          <div
            className="np-seek"
            role="slider"
            tabIndex={0}
            aria-label="Seek"
            aria-valuemin={0}
            aria-valuemax={Math.round(durationMs / 1000)}
            aria-valuenow={Math.round(smoothPosition / 1000)}
            aria-valuetext={`${formatTime(smoothPosition)} of ${formatTime(durationMs)}`}
            ref={seekSlider.railRef}
            {...seekSlider.handlers}
            onKeyDown={onSeekKeyDown}
          >
            <div className="np-seek-track" />
            <div className="np-seek-fill" style={{ width: `${ratio * 100}%` }} />
            <div className="np-seek-thumb" style={{ left: `${ratio * 100}%` }} />
          </div>
          <div className="np-times">
            <span>{formatTime(smoothPosition)}</span>
            <span>
              −
              {formatTime(
                Math.max(0, Math.ceil((durationMs - smoothPosition) / 1000) * 1000),
              )}
            </span>
          </div>

          <div className="np-transport">
            <button
              className={shuffle ? "tbtn is-on" : "tbtn"}
              aria-label="Shuffle"
              aria-pressed={shuffle}
              data-tip={shuffle ? "Shuffle on" : "Shuffle"}
              onClick={() => setShuffle(!shuffle)}
            >
              <Icon id="i-shuffle" />
            </button>
            <button className="tbtn" aria-label="Previous" data-tip="Previous (K)" onClick={() => void previous()}>
              <Icon id="i-prev" />
            </button>
            <button
              className="tbtn-main"
              aria-label={playing ? "Pause" : "Play"}
              data-tip={playing ? "Pause (Space)" : "Play (Space)"}
              onClick={() => void toggle()}
            >
              <Icon id={playing ? "i-pause" : "i-play"} />
            </button>
            <button className="tbtn" aria-label="Next" data-tip="Next (J)" onClick={() => void next()}>
              <Icon id="i-next" />
            </button>
            <button
              className={repeat === "off" ? "tbtn" : "tbtn is-on"}
              aria-label={`Repeat ${repeat}`}
              data-tip={`Repeat: ${repeat} — click to change`}
              onClick={() => cycleRepeat()}
            >
              <Icon id={repeat === "one" ? "i-repeat-one" : "i-repeat"} />
            </button>
          </div>

          <Spectrum />
        </section>

        <aside className="np-inspector">
          <div className="np-tabs">
            <button
              className={tab === "queue" ? "np-tab is-on" : "np-tab"}
              aria-pressed={tab === "queue"}
              onClick={() => setTab("queue")}
            >
              Queue
            </button>
            <button
              className={tab === "audio" ? "np-tab is-on" : "np-tab"}
              aria-pressed={tab === "audio"}
              onClick={() => setTab("audio")}
            >
              Audio
            </button>
            <button
              className={tab === "lyrics" ? "np-tab is-on" : "np-tab"}
              aria-pressed={tab === "lyrics"}
              onClick={() => setTab("lyrics")}
            >
              Lyrics
            </button>
          </div>
          <div className="np-inspector-body">
            {tab === "queue" ? <QueuePanel /> : tab === "lyrics" ? <LyricsPanel /> : <Equalizer />}
          </div>
        </aside>
      </div>
    </div>
  );
}
