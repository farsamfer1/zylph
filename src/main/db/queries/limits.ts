/**
 * Pagination clamping shared by every list query: `offset`/`limit` are clamped to
 * `[0, 500]` and never trusted from IPC.
 */

export const MAX_LIMIT = 500;
export const DEFAULT_LIMIT = 100;

function finiteInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

export function clampOffset(value: unknown): number {
  const offset = finiteInteger(value);
  if (offset === null || offset < 0) return 0;
  return offset;
}

export function clampLimit(value: unknown, fallback = DEFAULT_LIMIT): number {
  const limit = finiteInteger(value);
  if (limit === null || limit < 0) return fallback;
  return Math.min(limit, MAX_LIMIT);
}

/** Sort fields are an allowlist; SQL identifiers are never interpolated from input. */
export function pickFromAllowlist<T extends string>(
  value: unknown,
  allowlist: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof value === "string" && allowlist.has(value as T) ? (value as T) : fallback;
}

export function isFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}
