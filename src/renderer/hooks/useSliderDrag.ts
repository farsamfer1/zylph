import { useCallback, useEffect, useRef } from "react";

/**
 * Pointer slider behaviour for the seek and volume rails.
 *
 * A click-only rail is a poor control: you cannot scrub, you cannot fine-tune, and on a
 * trackpad you get nothing. This returns handlers for pointer drag (captured, so the gesture
 * survives leaving the rail), wheel nudges (non-passive listener so it doesn't scroll the
 * page) and keeps the keyboard path owned by the caller.
 */

export interface SliderDragOptions {
  /** Called with a 0..1 fraction while dragging. */
  onFraction: (fraction: number) => void;
  /** Called with a signed step on each wheel notch (positive = increase). */
  onWheelStep?: (direction: 1 | -1) => void;
  disabled?: boolean;
}

const fractionFromEvent = (element: HTMLElement, clientX: number): number => {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
};

export function useSliderDrag({ onFraction, onWheelStep, disabled = false }: SliderDragOptions) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (disabled) return;
      event.preventDefault();
      const rail = event.currentTarget;
      rail.setPointerCapture(event.pointerId);
      draggingRef.current = true;
      rail.classList.add("is-dragging");
      onFraction(fractionFromEvent(rail, event.clientX));
    },
    [disabled, onFraction],
  );

  const onPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current || disabled) return;
      onFraction(fractionFromEvent(event.currentTarget, event.clientX));
    },
    [disabled, onFraction],
  );

  const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    draggingRef.current = false;
    event.currentTarget.classList.remove("is-dragging");
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  // React attaches wheel listeners passively, so preventDefault would be ignored; a native
  // non-passive listener is required to keep the page from scrolling under the cursor.
  useEffect(() => {
    const rail = railRef.current;
    if (rail === null || onWheelStep === undefined) return;
    const handler = (event: WheelEvent): void => {
      if (disabled) return;
      event.preventDefault();
      onWheelStep(event.deltaY < 0 ? 1 : -1);
    };
    rail.addEventListener("wheel", handler, { passive: false });
    return () => rail.removeEventListener("wheel", handler);
  }, [disabled, onWheelStep]);

  return {
    railRef,
    handlers: { onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag },
  };
}
