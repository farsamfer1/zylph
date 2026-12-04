import { useEffect, useRef, useState } from "react";

/**
 * The one tooltip layer.
 *
 * Icon-only controls carry a `data-tip="Play"` attribute; this delegated layer turns hover
 * (after a short pause) and keyboard focus (immediately) into a small labelled box near the
 * control. Delegation keeps it to one listener set for the whole app and means a button does
 * not have to import anything to gain a tooltip.
 *
 * Rules: the tooltip never takes focus or part in the tab order, is hidden from screen readers
 * (the control already has an accessible name), hides on scroll/press/Escape/blur, and flips
 * below its control when there is no room above it.
 */

interface TipState {
  text: string;
  x: number;
  y: number;
  below: boolean;
}

const SHOW_DELAY_MS = 420;
const VIEWPORT_PAD = 12;

function tippedElement(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null;
  const element = target.closest<HTMLElement>("[data-tip]");
  if (element === null) return null;
  if (element.dataset.tip === undefined || element.dataset.tip.trim() === "") return null;
  return element;
}

function place(element: HTMLElement, text: string): TipState {
  const rect = element.getBoundingClientRect();
  // A tooltip under the titlebar would cover the window controls; show it below instead.
  const below = rect.top < 52;
  const x = Math.min(Math.max(rect.left + rect.width / 2, VIEWPORT_PAD), window.innerWidth - VIEWPORT_PAD);
  const y = below ? rect.bottom + 8 : rect.top - 8;
  return { text, x, y, below };
}

export function TooltipLayer() {
  const [tip, setTip] = useState<TipState | null>(null);
  const timer = useRef<number | null>(null);
  const shownFor = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const clearTimer = (): void => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
    const hide = (): void => {
      clearTimer();
      shownFor.current = null;
      setTip(null);
    };
    const show = (element: HTMLElement): void => {
      clearTimer();
      shownFor.current = element;
      setTip(place(element, element.dataset.tip ?? ""));
    };

    const onPointerOver = (event: PointerEvent): void => {
      const element = tippedElement(event.target);
      if (element === null) {
        // Moving onto an untipped surface dismisses the previous tip immediately; otherwise a
        // tooltip can outlive the control it described (that control may even have unmounted).
        if (shownFor.current !== null) hide();
        else clearTimer();
        return;
      }
      if (element === shownFor.current) return;
      clearTimer();
      if (shownFor.current !== null) hide();
      timer.current = window.setTimeout(() => show(element), SHOW_DELAY_MS);
    };
    const onPointerOut = (event: PointerEvent): void => {
      const element = tippedElement(event.target);
      if (element === null) return;
      const next = event.relatedTarget;
      if (next instanceof Node && element.contains(next)) return;
      if (element === shownFor.current) hide();
      else clearTimer();
    };
    const onFocusIn = (event: FocusEvent): void => {
      const element = tippedElement(event.target);
      if (element !== null) show(element);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") hide();
    };

    document.addEventListener("pointerover", onPointerOver);
    document.addEventListener("pointerout", onPointerOut);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", hide);
    document.addEventListener("scroll", hide, true);
    return () => {
      clearTimer();
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("pointerout", onPointerOut);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", hide);
      document.removeEventListener("scroll", hide, true);
    };
  }, []);

  if (tip === null) return null;
  return (
    <div
      className={tip.below ? "tip is-below" : "tip"}
      role="tooltip"
      aria-hidden="true"
      style={{ left: tip.x, top: tip.y }}
    >
      {tip.text}
    </div>
  );
}
