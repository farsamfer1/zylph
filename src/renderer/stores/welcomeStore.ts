import { create } from "zustand";

/**
 * First-run state for the welcome screen.
 *
 * `seen` is persisted (localStorage, own key) so the screen appears exactly once per profile.
 * A profile that already has a library marks it seen without showing anything — the screen is
 * for setting up a new library, not for greeting someone who already has one. `replayRequested`
 * is transient: Preferences → About can reopen the screen without clearing the flag.
 */

const STORAGE_KEY = "zylph.welcome.v1";
const SEEN = "seen";

function readSeen(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === SEEN;
  } catch {
    // Storage unavailable (or a stripped-down preview): treat as seen, never block the app.
    return true;
  }
}

interface WelcomeState {
  seen: boolean;
  replayRequested: boolean;
  markSeen(): void;
  requestReplay(): void;
  clearReplay(): void;
}

export const useWelcome = create<WelcomeState>((set) => ({
  seen: readSeen(),
  replayRequested: false,

  markSeen: () => {
    try {
      localStorage.setItem(STORAGE_KEY, SEEN);
    } catch {
      // Persisting is best-effort; the screen still closes for this session.
    }
    set({ seen: true });
  },

  requestReplay: () => set({ replayRequested: true }),
  clearReplay: () => set({ replayRequested: false }),
}));
