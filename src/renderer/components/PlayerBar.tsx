import { Cover } from "./Cover";
import { Marquee } from "./Marquee";
import { useSliderDrag } from "../hooks/useSliderDrag";
import { useSmoothPosition } from "../hooks/useSmoothPosition";
import { loadPlaybackPrefs } from "../stores/playbackPrefs";
import { usePlayerStore } from "../stores/playerStore";
import { useQueueStore } from "../stores/queueStore";
import { useUiStore } from "../stores/uiStore";

/**
 * Queue-button badge: positions after the playing row. When nothing is playing the cursor is
 * the row Play will start, so everything from there on is still up next.
 */
const upcomingCount = (
  state: { order: number[]; cursor: number },
  hasTrack: boolean,
): number => {
  const from = hasTrack && state.cursor >= 0 ? state.cursor + 1 : Math.max(0, state.cursor);
  return Math.max(0, state.order.length - from);
};

/**
 * The player bar: reads the engine's snapshot through the store and issues commands.
 * No playback logic lives here — every control is one store call.
 */

const formatTime = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) return "0:00";
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

function Icon({ id, size }: { id: string; size?: string }) {
  return (
    <svg className={size ?? "icon"}>
      <use href={`#${id}`} />
    </svg>
  );
}

export function PlayerBar() {
  const status = usePlayerStore((state) => state.status);
  const title = usePlayerStore((state) => state.title);
  const artistName = usePlayerStore((state) => state.artistName);
  const albumTitle = usePlayerStore((state) => state.albumTitle);
  const artId = usePlayerStore((state) => state.artId);
  const trackId = usePlayerStore((state) => state.trackId);
  const durationMs = usePlayerStore((state) => state.durationMs);
  const positionMs = usePlayerStore((state) => state.positionMs);
  const volume = usePlayerStore((state) => state.volume);
  const muted = usePlayerStore((state) => state.muted);
  const shuffle = usePlayerStore((state) => state.shuffle);
  const repeat = usePlayerStore((state) => state.repeat);
  const error = usePlayerStore((state) => state.error);
  const hasTrack = title !== null;
  const upcoming = useQueueStore((state) => upcomingCount(state, hasTrack));
  const smoothPosition = useSmoothPosition();

  const toggle = usePlayerStore((state) => state.toggle);
  const next = usePlayerStore((state) => state.next);
  const previous = usePlayerStore((state) => state.previous);
  const seek = usePlayerStore((state) => state.seek);
  const setVolume = usePlayerStore((state) => state.setVolume);
  const setMuted = usePlayerStore((state) => state.setMuted);
  const setShuffle = usePlayerStore((state) => state.setShuffle);
  const cycleRepeat = usePlayerStore((state) => state.cycleRepeat);
  const navigate = useUiStore((state) => state.navigate);
  const openNowPlaying = useUiStore((state) => state.openNowPlaying);

  const playing = status === "playing";
  const ratio = durationMs > 0 ? Math.min(1, Math.max(0, smoothPosition / durationMs)) : 0;

  const onSeekKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!hasTrack || durationMs <= 0) return;
    const steps = loadPlaybackPrefs();
    const step = event.shiftKey ? steps.longSeekStepMs : steps.seekStepMs;
    const handled =
      event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "Home" ||
      event.key === "End";
    if (!handled) return;
    // The surface is the slider: do not let the global seek shortcut fire twice.
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "ArrowLeft") seek(Math.max(0, positionMs - step));
    else if (event.key === "ArrowRight") seek(Math.min(durationMs, positionMs + step));
    else if (event.key === "Home") seek(0);
    else seek(durationMs);
  };

  const seekSlider = useSliderDrag({
    disabled: !hasTrack || durationMs <= 0,
    onFraction: (fraction) => seek(Math.round(fraction * durationMs)),
    onWheelStep: (direction) => seek(Math.round(Math.min(durationMs, Math.max(0, positionMs + direction * 5_000)))),
  });
  // Adjusting the volume while muted is the standard way out of mute: it must not stay silent
  // with the rail showing a level, so every volume change clears the mute first.
  const setAudibleVolume = (next: number): void => {
    if (muted) setMuted(false);
    setVolume(Math.min(1, Math.max(0, next)));
  };
  const volumeSlider = useSliderDrag({
    onFraction: (fraction) => setAudibleVolume(fraction),
    onWheelStep: (direction) => setAudibleVolume(volume + direction * 0.05),
  });

  return (
    <footer className="player">
      <div className="np-left">
        <Cover key={trackId ?? 0} artId={artId} seedId={trackId ?? 0} className="np-art np-art-swap" />
        <div className="np-titles">
          <Marquee className="np-title" text={title ?? "Nothing playing"} />
          {error !== null ? (
            // A track that will not load must never look like a paused one.
            <div className="np-sub np-error" role="status" aria-live="polite" title={error.message}>
              Couldn’t play this track · {error.code === "FILE_MISSING" ? "file is missing" : "unreadable file"}
            </div>
          ) : hasTrack ? (
            <Marquee
              className="np-sub"
              text={`${artistName ?? ""}${albumTitle ? `  ·  ${albumTitle}` : ""}`}
            />
          ) : null}
        </div>
      </div>

      <div className="transport-wrap">
        <div className="transport">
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
        <div className="seek-row">
          <span className="time now">{formatTime(smoothPosition)}</span>
          <div
            className="seek"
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
            <div className="seek-track" />
            <div className="seek-fill" style={{ width: `${ratio * 100}%` }} />
            <div className="seek-thumb" style={{ left: `${ratio * 100}%` }} />
          </div>
          <span className="time">{formatTime(durationMs)}</span>
        </div>
      </div>

      <div className="np-right">
        <div className={muted ? "vol is-muted" : "vol"}>
          <button
            className="icon-btn"
            aria-label={muted ? "Unmute" : "Mute"}
            aria-pressed={muted}
            data-tip={muted ? "Unmute (M)" : "Mute (M)"}
            onClick={() => {
              if (muted) setMuted(false);
              else if (volume <= 0) setVolume(0.8);
              else setMuted(true);
            }}
          >
            <Icon id={muted || volume <= 0 ? "i-mute" : "i-volume"} />
          </button>
          <div
            className="vol-rail"
            role="slider"
            tabIndex={0}
            aria-label="Volume"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={muted ? 0 : Math.round(volume * 100)}
            aria-valuetext={muted ? "Muted" : `${Math.round(volume * 100)}%`}
            ref={volumeSlider.railRef}
            {...volumeSlider.handlers}
            onKeyDown={(event) => {
              const step = 0.05;
              if (event.key === "ArrowUp" || event.key === "ArrowRight") {
                event.preventDefault();
                event.stopPropagation();
                setAudibleVolume(volume + step);
              } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
                event.preventDefault();
                event.stopPropagation();
                setAudibleVolume(volume - step);
              } else if (event.key === "Home") {
                event.preventDefault();
                event.stopPropagation();
                setAudibleVolume(0);
              } else if (event.key === "End") {
                event.preventDefault();
                event.stopPropagation();
                setAudibleVolume(1);
              }
            }}
          >
            <div className="vol-track" />
            <div className="vol-fill" style={{ width: muted ? "0%" : `${volume * 100}%` }} />
          </div>
        </div>
        <span className="vsep" />
        <button
          className="icon-btn queue-btn"
          aria-label={upcoming > 0 ? `Open queue, ${upcoming} up next` : "Open queue"}
          data-tip={upcoming > 0 ? `Queue — ${upcoming} up next (Q)` : "Queue (Q)"}
          onClick={() => openNowPlaying("queue")}
        >
          <Icon id="i-queue" />
          {upcoming > 0 ? <span className="queue-badge" aria-hidden="true">{upcoming > 99 ? "99+" : upcoming}</span> : null}
        </button>
        <button
          className="icon-btn"
          aria-label="Open audio settings"
          data-tip="Audio: EQ, crossfade, ReplayGain (E)"
          onClick={() => openNowPlaying("audio")}
        >
          <Icon id="i-eq" />
        </button>
        <button
          className="icon-btn"
          aria-label="Open now playing"
          data-tip="Now playing (F)"
          onClick={() => navigate({ kind: "nowplaying" })}
        >
          <Icon id="i-expand" />
        </button>
      </div>
    </footer>
  );
}
