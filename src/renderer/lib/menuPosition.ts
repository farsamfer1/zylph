/**
 * Keeps a fixed-position popover inside the window. Menus anchor to a cursor or a button,
 * both of which can sit near an edge; measuring the rendered panel and clamping is more
 * reliable than guessing a width/height per menu.
 */
export interface ViewportSize {
  width: number;
  height: number;
}

export interface MenuPoint {
  x: number;
  y: number;
}

export function clampMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewport: ViewportSize,
  margin = 8,
): MenuPoint {
  const maxX = Math.max(margin, viewport.width - width - margin);
  const maxY = Math.max(margin, viewport.height - height - margin);
  return {
    x: Math.min(Math.max(x, margin), maxX),
    y: Math.min(Math.max(y, margin), maxY),
  };
}
