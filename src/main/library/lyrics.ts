/**
 * `.lrc` sidecar lyrics: parsed in the main process so the renderer receives timed
 * lines and a bare file name, never a filesystem path.
 *
 * Parser rules (see `parseLrc`):
 * - Timestamps: `[mm:ss]`, `[mm:ss.xx]`, `[m:ss]`, and the colon-decimal `[mm:ss:xx]` some
 *   players write. `mm` is unbounded (long tracks > 59 min); `ss` must be 0-59. The fraction
 *   digits are hundredths scaled by magnitude: 1 digit is tenths (`:5` -> 500 ms), 2 are
 *   centiseconds (`:50` -> 500 ms), 3 are milliseconds (`:500` -> 500 ms) — i.e. the digits
 *   are right-padded with zeros to 3 places.
 * - `[offset:+/-ms]` (last one wins, normally on its own metadata line) shifts every
 *   timestamp, including lines above it. Times clamp to >= 0 so a negative offset can never
 *   produce a negative `timeMs`.
 * - Metadata tags (`[ar:…]`, `[ti:…]`, `[al:…]`, `[by:…]`, `[offset:…]`, `[length:…]`, any
 *   leading `word:value` bracket) are never lines.
 * - A line without at least one valid timestamp is not a lyric line; malformed leading
 *   bracket tokens are skipped and never throw.
 * - Multiple timestamps on one line emit one line per timestamp (same text). Output is
 *   sorted ascending by time, stable: equal times keep file order.
 * - Text is kept verbatim apart from whitespace after the last tag and trailing whitespace.
 *   UTF-8 BOM, CRLF/LF/CR line endings and blank lines are handled.
 */
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { LyricLine } from "../../shared/types/lyrics";

/** Result of finding + parsing a track's sidecar. `fileName` is a basename, not a path. */
export interface LyricsFileResult {
  fileName: string;
  lines: LyricLine[];
}

/** A sidecar larger than this is not a lyrics file; never load it into memory (256 KiB). */
const MAX_LYRICS_BYTES = 256 * 1024;

/** Linux filesystems are case-sensitive, so the common casings are tried explicitly. */
const SIDECAR_EXTENSIONS = [".lrc", ".LRC", ".Lrc"] as const;

/** `[mm:ss]`, `[mm:ss.xx]`, `[m:ss]`, and the colon-decimal `[mm:ss:xx]` variant. */
const TIMESTAMP = /^(\d+):(\d{1,2})(?:[.:](\d{1,3}))?$/;

/** Any `word:value` tag in the leading bracket block (`ar`, `ti`, `al`, `by`, `length`, …). */
const METADATA_TAG = /^[a-z][a-z0-9_-]*\s*:/i;

/** Standard `[offset:+/-ms]`; parsed separately from the metadata tags. */
const OFFSET_TAG = /^offset\s*:\s*([+-]?\d+)\s*$/i;

/** One consecutive `[...]` token at the start of a line, with its exclusive end offset. */
interface BracketToken {
  token: string;
  end: number;
}

/** Leading `[...]` tokens, valid or not: a line's tag block ends at the first non-bracket. */
function leadingBracketTokens(line: string): BracketToken[] {
  const tokens: BracketToken[] = [];
  let index = 0;
  while (line[index] === "[") {
    const close = line.indexOf("]", index + 1);
    if (close === -1) break;
    tokens.push({ token: line.slice(index + 1, close), end: close + 1 });
    index = close + 1;
  }
  return tokens;
}

/** Converts fraction digits to ms: right-padded to 3 places (`.5` = 500, `.50` = 500). */
function fractionToMs(digits: string | undefined): number {
  return digits === undefined ? 0 : Number(digits.padEnd(3, "0"));
}

/** Parses one bracket token as an absolute LRC timestamp; `null` means malformed. */
function parseTimestamp(token: string): number | null {
  const match = TIMESTAMP.exec(token.trim());
  if (match === null) return null;
  const minutes = Number(match[1]);
  const seconds = Number(match[2]);
  if (!Number.isSafeInteger(minutes) || seconds > 59) return null;
  const timeMs = (minutes * 60 + seconds) * 1000 + fractionToMs(match[3]);
  return Number.isSafeInteger(timeMs) ? timeMs : null;
}

/** Parses one bracket token as `[offset:+/-ms]`; `null` when it is some other tag. */
function parseOffsetTag(token: string): number | null {
  const match = OFFSET_TAG.exec(token.trim());
  if (match === null) return null;
  const offsetMs = Number(match[1]);
  return Number.isSafeInteger(offsetMs) ? offsetMs : null;
}

/** True for `[ar:…]`, `[ti:…]`, `[al:…]`, `[by:…]`, `[length:…]`, `[offset:…]`, … */
function isMetadataTag(token: string): boolean {
  return METADATA_TAG.test(token.trim());
}

/**
 * Parses LRC text into time-ordered lines. Pure and total: malformed input never throws,
 * it just contributes no line.
 */
export function parseLrc(text: string): LyricLine[] {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rawLines = source.split(/\r\n|\n|\r/);

  // Pass 1: `[offset:…]` applies to every timestamp in the file, including earlier lines.
  // Only the leading tag block is scanned, so a literal "[offset:" inside lyric text is text.
  let offsetMs = 0;
  for (const line of rawLines) {
    for (const { token } of leadingBracketTokens(line)) {
      const offset = parseOffsetTag(token);
      if (offset !== null) {
        offsetMs = offset;
        continue;
      }
      if (isMetadataTag(token)) continue;
      break;
    }
  }

  // Pass 2: leading tag block -> timestamps + text; a line with no valid stamp is dropped.
  const entries: Array<{ timeMs: number; text: string; order: number }> = [];
  let order = 0;
  for (const line of rawLines) {
    const tokens = leadingBracketTokens(line);
    if (tokens.length === 0) continue;

    const timestamps: number[] = [];
    let textStart = 0;
    for (const { token, end } of tokens) {
      const timestamp = parseTimestamp(token);
      if (timestamp !== null) timestamps.push(timestamp);
      // Metadata tokens and malformed stamps are ignored; either way they are not text.
      textStart = end;
    }
    if (timestamps.length === 0) continue;

    const text = line.slice(textStart).replace(/^\s+/, "").trimEnd();
    for (const timestamp of timestamps) {
      entries.push({ timeMs: Math.max(0, timestamp + offsetMs), text, order: order++ });
    }
  }

  // Stable by construction: equal times keep the order they appeared in (file/stamp order).
  entries.sort((left, right) => left.timeMs - right.timeMs || left.order - right.order);
  return entries.map(({ timeMs, text }) => ({ timeMs, text }));
}

/**
 * Finds a same-basename sidecar next to `trackPath` (`Song.flac` -> `Song.lrc`, then
 * `Song.LRC`, `Song.Lrc`) and parses it.
 *
 * Returns `null` when there is no sidecar, it is unreadable, it yields no lines (empty or
 * metadata-only), or it exceeds the 256 KiB cap (checked before reading). Never throws; the
 * renderer simply shows "no lyrics". `fileName` is always a bare basename.
 */
export async function readLyricsForTrack(trackPath: string): Promise<LyricsFileResult | null> {
  const directory = dirname(trackPath);
  const stem = basename(trackPath, extname(trackPath));

  for (const extension of SIDECAR_EXTENSIONS) {
    const sidecarPath = join(directory, `${stem}${extension}`);
    let content: string;
    try {
      const info = await stat(sidecarPath);
      if (!info.isFile()) continue;
      if (info.size > MAX_LYRICS_BYTES) return null;
      content = await readFile(sidecarPath, "utf8");
    } catch {
      // Missing, unreadable or a directory: try the next casing, then give up.
      continue;
    }

    const lines = parseLrc(content);
    if (lines.length === 0) return null;
    return { fileName: basename(sidecarPath), lines };
  }

  return null;
}
