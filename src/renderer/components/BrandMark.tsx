/**
 * The Zylph mark: four stacked bars stepped into a Z, the second bar in the accent colour.
 * One component so the titlebar, the immersive view and the first-run screen cannot drift
 * apart. Geometry lives in assets/brand/mark.svg (100-unit optical square).
 */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 100 100" aria-hidden="true" focusable="false">
      <rect x="12" y="14" width="76" height="12" fill="currentColor" />
      <rect x="40" y="36" width="48" height="12" fill="var(--amber)" />
      <rect x="12" y="58" width="48" height="12" fill="currentColor" />
      <rect x="12" y="80" width="76" height="12" fill="currentColor" />
    </svg>
  );
}
