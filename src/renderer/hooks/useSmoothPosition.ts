import { useEffect, useRef, useState } from "react";
import { usePlayerStore } from "../stores/playerStore";

/**
 * Interpolates the engine's 4 Hz position snapshots into a 60 fps position for the player bar.
 *
 * Two rules keep the bar honest:
 *
 *  - It only advances by *frame* deltas since the last snapshot, never by wall-clock time since
 *    the snapshot arrived. Anchoring to the arrival time and adding `performance.now() - at`
 *    looks equivalent, but the anchor is arbitrarily old after a pause: resuming would credit
 *    the whole pause as progress, leap the bar forward, and snap back on the next snapshot.
 *    A gap longer than one snapshot interval (pause, blocked main thread, hidden window) is
 *    therefore skipped and left to the next snapshot.
 *  - A new track is never smoothed across. The state remembers which track its value belongs
 *    to, so the first paint after a track change shows the new track's own position instead of
 *    the outgoing position divided by the new duration.
 */

/** One frame can never stand in for more than the distance to the next snapshot. */
const MAX_FRAME_STEP_MS = 250;

interface Smoothed {
  trackId: number | null;
  value: number;
}

export function useSmoothPosition(): number {
  const status = usePlayerStore((state) => state.status);
  const positionMs = usePlayerStore((state) => state.positionMs);
  const durationMs = usePlayerStore((state) => state.durationMs);
  const trackId = usePlayerStore((state) => state.trackId);

  const [smooth, setSmooth] = useState<Smoothed>({ trackId, value: positionMs });
  const anchor = useRef<Smoothed>({ trackId, value: positionMs });

  // Every snapshot is truth: seeks, track changes and pauses land here immediately.
  useEffect(() => {
    anchor.current = { trackId, value: positionMs };
    setSmooth({ trackId, value: positionMs });
  }, [positionMs, trackId]);

  useEffect(() => {
    if (status !== "playing") return;
    let frame = 0;
    let last = performance.now();
    const tick = (): void => {
      const now = performance.now();
      const step = now - last;
      last = now;
      // A long step means the loop was not running (or the window was hidden); playback did
      // not advance by that much, so skip it and wait for the snapshot that follows.
      if (step > 0 && step <= MAX_FRAME_STEP_MS) {
        const next = anchor.current.value + step;
        anchor.current = { trackId: anchor.current.trackId, value: next };
        setSmooth({ trackId: anchor.current.trackId, value: durationMs > 0 ? Math.min(durationMs, next) : next });
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [status, durationMs, trackId]);

  // The first paint of a new track must not reuse the outgoing track's smoothing history.
  return smooth.trackId === trackId ? smooth.value : positionMs;
}
