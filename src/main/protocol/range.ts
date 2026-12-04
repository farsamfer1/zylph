/**
 * Pure single-range parser for `zylph-media://` responses.
 *
 * Chromium asks for one range at a time when seeking a media element. The handler must answer
 * `206` + `Content-Range` for that case, `416` when the range starts past EOF, and a plain `200`
 * for everything it does not understand (a malformed or multi-range header must never be guessed
 * into a partial body: RFC 9110 says an unparsable Range is ignored).
 *
 * No I/O, no Electron, no DOM — unit tested directly (`test/unit/audio/range.test.ts`).
 */

/** Inclusive byte offsets, so `{ start: 0, end: 0 }` is a one-byte body. */
export interface ByteRange {
  start: number;
  end: number;
}

export type ParsedRange =
  /** No `Range` header (or an empty one): answer `200` with the whole file. */
  | { kind: "none" }
  /** A single satisfiable range: answer `206` with exactly these bytes. */
  | { kind: "satisfiable"; range: ByteRange }
  /** `first >= size` or `suffix === 0`: answer `416` with `Content-Range: bytes * / <size>`. */
  | { kind: "unsatisfiable" }
  /** Malformed, multi-range or a unit other than `bytes`: ignore it and answer `200`. */
  | { kind: "ignored" };

/** Any more digits than this cannot be a file offset (and would lose precision as a double). */
const MAX_SAFE_DIGITS = 15;

/** `bytes=<ranges>` with optional whitespace, case-insensitive unit (RFC 9110 §14.1.1). */
const RANGE_UNIT_PATTERN = /^\s*bytes\s*=\s*(.+)$/i;

/**
 * @param header raw `Range` header value, or null/undefined when absent
 * @param size file size in bytes (>= 0)
 */
export function parseRangeHeader(header: string | null | undefined, size: number): ParsedRange {
  if (header === null || header === undefined) return { kind: "none" };
  if (header.trim().length === 0) return { kind: "none" };
  const match = RANGE_UNIT_PATTERN.exec(header);
  if (!match) return { kind: "ignored" };
  const specs = (match[1] as string).split(",");
  // A single range only: no multipart/byteranges in v1 (§2.1 "no multi-range").
  if (specs.length !== 1) return { kind: "ignored" };
  const spec = (specs[0] as string).trim();
  if (spec.length === 0) return { kind: "ignored" };

  const dash = spec.indexOf("-");
  if (dash < 0) return { kind: "ignored" };
  const firstText = spec.slice(0, dash).trim();
  const lastText = spec.slice(dash + 1).trim();

  if (firstText.length === 0) {
    // suffix-range: the last N bytes.
    if (!isDigits(lastText)) return { kind: "ignored" };
    const suffix = parseOffset(lastText);
    if (suffix === 0) return { kind: "unsatisfiable" };
    if (size <= 0) return { kind: "unsatisfiable" };
    if (suffix === Number.POSITIVE_INFINITY) return { kind: "satisfiable", range: { start: 0, end: size - 1 } };
    const start = Math.max(0, size - suffix);
    return { kind: "satisfiable", range: { start, end: size - 1 } };
  }

  if (!isDigits(firstText)) return { kind: "ignored" };
  if (lastText.length > 0 && !isDigits(lastText)) return { kind: "ignored" };
  const first = parseOffset(firstText);
  if (first === Number.POSITIVE_INFINITY || first >= size) return { kind: "unsatisfiable" };

  if (lastText.length === 0) return { kind: "satisfiable", range: { start: first, end: size - 1 } };
  const last = parseOffset(lastText);
  // `last < first` is an invalid range-spec: ignore the header rather than invent a range.
  if (last !== Number.POSITIVE_INFINITY && last < first) return { kind: "ignored" };
  const end = last === Number.POSITIVE_INFINITY ? size - 1 : Math.min(last, size - 1);
  return { kind: "satisfiable", range: { start: first, end } };
}

/** `bytes <start>-<end>/<size>` for a `206` response. */
export function formatContentRange(range: ByteRange, size: number): string {
  return `bytes ${range.start}-${range.end}/${size}`;
}

/** `bytes * / <size>` for a `416` response (no space before the slash in the wire format). */
export function formatUnsatisfiableRange(size: number): string {
  return `bytes */${size}`;
}

/** Number of bytes a satisfiable range covers. */
export function byteRangeLength(range: ByteRange): number {
  return range.end - range.start + 1;
}

function isDigits(text: string): boolean {
  return text.length > 0 && /^[0-9]+$/.test(text);
}

/** Parses a digit string; absurdly long values saturate to Infinity instead of losing precision. */
function parseOffset(digits: string): number {
  if (digits.length > MAX_SAFE_DIGITS) return Number.POSITIVE_INFINITY;
  return Number.parseInt(digits, 10);
}
