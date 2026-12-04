import { useCallback, type KeyboardEvent, type RefObject } from "react";

/**
 * Arrow-key navigation for popover menus (`role="menu"`).
 *
 * A menu that only responds to Tab is technically reachable but not a menu: users expect
 * Up/Down to walk it and Home/End to jump. This walks the focusable menuitems in DOM order,
 * wraps around, and leaves Enter/Space to the native button activation.
 */
export function useMenuKeys(containerRef: RefObject<HTMLElement | null>) {
  return useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const container = containerRef.current;
      if (container === null) return;
      const items = Array.from(
        container.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'),
      );
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement as HTMLElement);
      let next: number | null = null;
      if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
      else if (event.key === "ArrowUp") next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = items.length - 1;
      if (next === null) return;
      event.preventDefault();
      items[next]?.focus();
    },
    [containerRef],
  );
}
