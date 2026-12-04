import { useEffect, useRef, useState } from "react";
import { useMenuKeys } from "../hooks/useMenuKeys";
import { useUiStore } from "../stores/uiStore";
import { SLEEP_OPTIONS, formatSleepRemaining, useSleepStore } from "../stores/sleepStore";

/**
 * The application menu, in the titlebar next to the window controls (⌘, opens Preferences).
 * It holds the things that belong to the application rather than the library: preferences,
 * the keyboard map, and About. Folder management is a library concern and lives in the rail.
 */
export function AppMenu() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const onMenuKeyDown = useMenuKeys(menuRef);
  const openPreferences = useUiStore((state) => state.openPreferences);
  const navigate = useUiStore((state) => state.navigate);
  const sleepMode = useSleepStore((state) => state.mode);
  const sleepMinutes = useSleepStore((state) => state.minutes);
  const sleepEndsAt = useSleepStore((state) => state.endsAt);
  const setSleepTimer = useSleepStore((state) => state.setSleepTimer);
  const setSleepMode = useSleepStore((state) => state.setSleepMode);
  const [now, setNow] = useState(() => Date.now());

  // The countdown is only rendered while the menu is open, so the tick lives here.
  useEffect(() => {
    if (!open || sleepEndsAt === null) return;
    setNow(Date.now());
    const ticker = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(ticker);
  }, [open, sleepEndsAt]);

  useEffect(() => {
    if (!open) return;
    // Menu keys belong to the menu; the global shortcut layer stands down while it is up.
    useUiStore.getState().enterMenu();
    const onPointerDown = (event: PointerEvent): void => {
      if (wrapRef.current !== null && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    // Focus the first item so the menu is usable from the keyboard immediately.
    window.requestAnimationFrame(() => {
      wrapRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      useUiStore.getState().exitMenu();
    };
  }, [open]);

  const choose = (action: () => void): void => {
    setOpen(false);
    action();
  };

  return (
    <div className="app-menu-wrap" ref={wrapRef}>
      <button
        ref={buttonRef}
        className="wb app-menu-btn"
        aria-label="Application menu"
        data-tip="App menu"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <svg className="icon" viewBox="0 0 16 16" aria-hidden>
          <circle cx="3.2" cy="8" r="1.25" fill="currentColor" />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" />
          <circle cx="12.8" cy="8" r="1.25" fill="currentColor" />
        </svg>
      </button>
      {open ? (
        <div
          className="app-menu"
          role="menu"
          aria-label="Application"
          ref={menuRef}
          onKeyDown={onMenuKeyDown}
        >
          <button
            role="menuitem"
            className="app-menu-item"
            onClick={() => choose(() => openPreferences("appearance"))}
          >
            Preferences
            <span className="app-menu-key">⌘,</span>
          </button>
          <button
            role="menuitem"
            className="app-menu-item"
            onClick={() => choose(() => openPreferences("keyboard"))}
          >
            Keyboard shortcuts
          </button>
          <div className="app-menu-divider" role="separator" />
          <button role="menuitem" className="app-menu-item" onClick={() => choose(() => navigate({ kind: "folders" }))}>
            Folders
          </button>

          <div className="app-menu-divider" role="separator" />
          <div className="app-menu-label" role="presentation">
            Sleep timer
            {sleepMode === "minutes" && sleepEndsAt !== null ? (
              <span className="app-menu-label-value">Sleep in {formatSleepRemaining(sleepEndsAt, now)}</span>
            ) : sleepMode === "track" ? (
              <span className="app-menu-label-value">At end of track</span>
            ) : sleepMode === "album" ? (
              <span className="app-menu-label-value">At end of album</span>
            ) : null}
          </div>
          <div className="app-menu-grid" role="group" aria-label="Sleep timer">
            <button
              role="menuitemradio"
              aria-checked={sleepMode === "off"}
              className={sleepMode === "off" ? "app-menu-chip is-on" : "app-menu-chip"}
              onClick={() => setSleepMode("off")}
            >
              Off
            </button>
            {SLEEP_OPTIONS.map((option) => (
              <button
                key={option.minutes}
                role="menuitemradio"
                aria-checked={sleepMode === "minutes" && sleepMinutes === option.minutes}
                className={
                  sleepMode === "minutes" && sleepMinutes === option.minutes
                    ? "app-menu-chip is-on"
                    : "app-menu-chip"
                }
                onClick={() => setSleepTimer(option.minutes)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="app-menu-grid" role="group" aria-label="Stop at end of">
            <button
              role="menuitemradio"
              aria-checked={sleepMode === "track"}
              className={sleepMode === "track" ? "app-menu-chip is-on" : "app-menu-chip"}
              onClick={() => setSleepMode("track")}
            >
              End of track
            </button>
            <button
              role="menuitemradio"
              aria-checked={sleepMode === "album"}
              className={sleepMode === "album" ? "app-menu-chip is-on" : "app-menu-chip"}
              onClick={() => setSleepMode("album")}
            >
              End of album
            </button>
          </div>
          <div className="app-menu-divider" role="separator" />
          <button role="menuitem" className="app-menu-item" onClick={() => choose(() => openPreferences("about"))}>
            About Zylph
          </button>
        </div>
      ) : null}
    </div>
  );
}
