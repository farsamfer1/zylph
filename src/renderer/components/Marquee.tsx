import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useAppearance } from "../stores/appearanceStore";

/**
 * Ping-pong marquee for titles that do not fit their slot.
 *
 * Measures the text against its container; only overflowing text gets the animation, so short
 * titles stay perfectly still. The strip glides right-to-left, pauses, then returns, like the
 * scrolling titles in classic players. Reduced motion and the in-app Animations switch fall back
 * to plain ellipsis, and list rows only scroll while hovered, focused or playing.
 */
export function Marquee({
  text,
  className = "",
  title,
  as = "div",
}: {
  text: string;
  className?: string;
  /** Native tooltip; defaults to the full text. */
  title?: string;
  as?: "div" | "span" | "h1" | "h2";
}) {
  const motion = useAppearance((state) => state.motion);
  const [reduced, setReduced] = useState(false);
  const [metrics, setMetrics] = useState<{ distance: number; duration: number } | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);

  useLayoutEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = (): void => setReduced(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const inner = textRef.current;
    if (container === null || inner === null) return undefined;

    const measure = (): void => {
      const distance = Math.ceil(inner.scrollWidth - container.clientWidth);
      if (distance <= 1) {
        setMetrics(null);
        return;
      }
      // ~45px/s reading speed plus a pause at both ends; bounded so nothing crawls.
      const duration = Math.min(18, Math.max(5, distance / 22 + 4));
      setMetrics({ distance, duration });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [text, className]);

  const active = metrics !== null && motion && !reduced;
  const style =
    active && metrics !== null
      ? ({
          "--mq-distance": `${metrics.distance}px`,
          "--mq-duration": `${metrics.duration}s`,
        } as CSSProperties)
      : undefined;

  const Tag = as;
  return (
    <Tag
      ref={containerRef as never}
      className={`marquee${active ? " is-overflowing" : ""}${className === "" ? "" : ` ${className}`}`}
      title={title ?? text}
      style={style}
      data-marquee={active ? "on" : undefined}
    >
      <span ref={textRef} className="marquee-text">
        {text}
      </span>
    </Tag>
  );
}
