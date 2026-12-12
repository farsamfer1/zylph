import { useEffect } from "react";
import { usePlayerStore } from "../stores/playerStore";
import { loadPlaybackPrefs } from "../stores/playbackPrefs";
import { useUiStore } from "../stores/uiStore";

/**
 * Global keyboard layer.
 *
 * Rules: never fire while the user is typing; every binding is a single plain key or an
 * explicit modifier chord; nothing here steals focus except the search request.
 */

/** Controls that own Space themselves (native button activation, select, sliders). */
const isControlTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest("button, a[href], select, input, textarea, [role='button'], [role='slider']")) {
    return true;
  }
  return false;
};

const isTypingTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
};

export function useKeyboard(enabled = true): void {
  useEffect(() => {
    if (!enabled) return;
    // `G` is a chord prefix (G then T/A): it waits briefly for the second key.
    let chordAt = 0;
    const onKeyDown = (event: KeyboardEvent): void => {
      const typing = isTypingTarget(event.target);
      const mod = event.metaKey || event.ctrlKey;
      const player = usePlayerStore.getState();
      const ui = useUiStore.getState();

      // Search focus works even while typing in something else: that is the point of it.
      if (mod && event.key.toLowerCase() === "k") {
        event.preventDefault();
        ui.navigate({ kind: "search" });
        ui.requestSearchFocus();
        return;
      }

      // An open menu owns the keyboard: its own listeners handle Escape, arrows and Enter, and
      // a letter typed over it must never reach the transport behind the menu.
      if (ui.menuDepth > 0) return;

      if (mod && event.key === "ArrowLeft" && !typing) {
        event.preventDefault();
        if (!ui.back()) player.seekBy(-30_000);
        return;
      }

      if (typing) {
        if (event.key === "Escape" && (event.target as HTMLElement).blur) {
          (event.target as HTMLElement).blur();
        }
        return;
      }

      // "/" focuses search from anywhere that is not a text field, like every CLI-adjacent
      // player. It has to come after the typing guard: otherwise a slash can never be typed
      // into the search box, a playlist name or a rename field ("AC/DC", "24/7").
      if (event.key === "/" && !mod && !event.altKey) {
        event.preventDefault();
        ui.navigate({ kind: "search" });
        ui.requestSearchFocus();
        return;
      }

      // G then T / A: jump to the library surfaces from anywhere (design §10).
      if (chordAt > 0 && Date.now() - chordAt < 1_200) {
        chordAt = 0;
        const second = event.key.toLowerCase();
        if (second === "t") {
          event.preventDefault();
          ui.navigate({ kind: "tracks" });
          return;
        }
        if (second === "a") {
          event.preventDefault();
          ui.navigate({ kind: "albums" });
          return;
        }
        if (second === "l") {
          event.preventDefault();
          ui.navigate({ kind: "loved" });
          return;
        }
        if (second === "f") {
          event.preventDefault();
          ui.navigate({ kind: "folders" });
          return;
        }
        if (second === "r") {
          event.preventDefault();
          ui.navigate({ kind: "recent" });
          return;
        }
      }

      switch (event.key) {
        case " ":
          // A focused control owns Space (buttons activate, sliders may use it). Stealing it
          // globally would make Tab+Space on "Add folder" toggle playback instead.
          if (isControlTarget(event.target)) return;
          event.preventDefault();
          void player.toggle();
          return;
        case "ArrowLeft": {
          event.preventDefault();
          const steps = loadPlaybackPrefs();
          player.seekBy(-(event.shiftKey ? steps.longSeekStepMs : steps.seekStepMs));
          return;
        }
        case "ArrowRight": {
          event.preventDefault();
          const steps = loadPlaybackPrefs();
          player.seekBy(event.shiftKey ? steps.longSeekStepMs : steps.seekStepMs);
          return;
        }
        case "ArrowUp":
          event.preventDefault();
          // Volume keys are also the way out of mute: a level change must be audible.
          if (player.muted) player.setMuted(false);
          player.adjustVolume(0.05);
          return;
        case "ArrowDown":
          event.preventDefault();
          if (player.muted) player.setMuted(false);
          player.adjustVolume(-0.05);
          return;
        case "j":
        case "J":
          event.preventDefault();
          void player.next();
          return;
        case "k":
        case "K":
          event.preventDefault();
          void player.previous();
          return;
        case "m":
        case "M":
          event.preventDefault();
          player.setMuted(!usePlayerStore.getState().muted);
          return;
        case ",":
          if (mod) {
            event.preventDefault();
            ui.openPreferences();
            return;
          }
          break;
        case "g":
        case "G":
          event.preventDefault();
          chordAt = Date.now();
          return;
        case "q":
        case "Q":
          event.preventDefault();
          ui.openNowPlaying("queue");
          return;
        case "e":
        case "E":
          event.preventDefault();
          ui.openNowPlaying("audio");
          return;
        case "f":
        case "F":
          event.preventDefault();
          ui.navigate({ kind: ui.view.kind === "nowplaying" ? "tracks" : "nowplaying" });
          return;
        case "Escape": {
          // Design §10: Escape closes an overlay or clears search. It is not a "go home"
          // key — being thrown out of Settings or Loved by it would be a surprise.
          const current = useUiStore.getState();
          if (current.view.kind === "nowplaying") {
            event.preventDefault();
            if (!current.back()) current.navigate({ kind: "tracks" });
            return;
          }
          if (current.view.kind === "search") {
            event.preventDefault();
            current.navigate({ kind: "tracks" });
          }
          return;
        }
        default:
          return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);
}
