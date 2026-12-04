import { useEffect, useRef } from "react";
import { BrandMark } from "../components/BrandMark";
import { Cover } from "../components/Cover";
import { useLibrary } from "../stores/libraryStore";

/**
 * First-run screen: one editorial page that introduces the app and does the only setup it
 * needs — point it at music. No wizard, no account, no theme picker.
 *
 * The right side is the app's own deterministic sleeve system, so the visual language is the
 * product's rather than a stock illustration. Covers, window drag/drop (the global
 * `FileDropZone`) and Escape all work; choosing a folder starts the normal scan and the shell
 * takes over.
 */

/** Fixed seeds: the same six sleeves every time, chosen to sit well together. */
const SLEEVE_SEEDS = [9, 27, 58, 73, 101, 144] as const;

export function WelcomeView({ onDone }: { onDone: () => void }) {
  const addFolder = useLibrary((state) => state.addFolder);
  const addFiles = useLibrary((state) => state.addFiles);
  const primaryRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    primaryRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onDone();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onDone]);

  const add = async (action: () => Promise<void>): Promise<void> => {
    await action();
    // A cancelled dialog leaves the first-run screen in place.
    if (useLibrary.getState().roots.length > 0) onDone();
  };

  return (
    <main className="welcome">
      <section className="welcome-copy">
        <div className="welcome-brand">
          <BrandMark />
          <span className="welcome-wordmark">Zylph</span>
        </div>
        <h1 className="welcome-title">Your music, where it already is.</h1>
        <p className="welcome-sub">
          Point Zylph at a folder. It builds a private index and never touches the files.
        </p>
        <div className="welcome-actions">
          <button
            ref={primaryRef}
            type="button"
            className="btn btn-primary"
            onClick={() => void add(addFolder)}
          >
            Choose a folder…
          </button>
          <button type="button" className="btn btn-ghost" onClick={() => void add(addFiles)}>
            Add files…
          </button>
          <button type="button" className="welcome-later" onClick={onDone}>
            Later
          </button>
        </div>
      </section>

      <div className="welcome-sleeves" aria-hidden>
        {SLEEVE_SEEDS.map((seed) => (
          <div className="welcome-sleeve" key={seed}>
            <Cover artId={null} seedId={seed} className="welcome-cover" loading="eager" />
          </div>
        ))}
      </div>
    </main>
  );
}
