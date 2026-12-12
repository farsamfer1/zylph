/**
 * m3u / m3u8 import-export: a pure parser + serializer, no Electron and no database
 *. The IPC layer only adds dialogs and index lookups.
 *
 * Written form (UTF-8, CRLF by default — Winamp, VLC, MusicBee and foobar2000 all accept it):
 *
 *   #EXTM3U
 *   #EXTINF:214,Artist - Title
 *   /abs/path/to/track.flac
 *
 * Read side is deliberately tolerant: `#EXTM3U` optional (a plain path list is valid m3u),
 * LF / CRLF / CR, a UTF-8 BOM, comments and unknown `#EXTINF` attributes (e.g. `tvg-id`),
 * and absolute or relative paths — relative ones resolve against the playlist file's
 * directory. Each entry keeps the path text exactly as read (`rawPath`), so
 * import -> export writes byte-identical bytes for the same directory.
 *
 * Lossless for unicode and RTL: paths and metadata are never normalised, folded or
 * re-encoded; the file is written as UTF-8 without a BOM.
 */
import { fileURLToPath } from "node:url";
import { isAbsolute, normalize, resolve } from "node:path";

export type M3uEol = "\n" | "\r\n";

export interface M3uEntry {
  /** Resolved absolute path (or the URL/raw path when it is not a local file path). */
  path: string;
  /** Whole seconds from `#EXTINF`; `null` = unknown (written back as `-1`). */
  durationSec: number | null;
  artist: string;
  title: string;
  /** Path text exactly as it appeared in the file, used to keep re-exports byte-stable. */
  rawPath?: string;
}

export interface M3uParseOptions {
  /** Directory containing the playlist file; relative entries resolve against it. */
  baseDir: string;
}

export interface M3uSerializeOptions {
  /** Defaults to CRLF: the safest line ending across players on every platform. */
  eol?: M3uEol;
  /** Defaults to true: text files end with a line break. */
  trailingNewline?: boolean;
}

export interface M3uTrackInput {
  path: string;
  title: string;
  artist?: string | null;
  durationMs?: number | null;
}

const BOM = "\uFEFF";
const EXTINF_PREFIX = "#EXTINF:";
const EXTINF_PREFIX_RE = /^#EXTINF:/i;
const EXT_M3U = /^#EXTM3U\b/i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const DISPLAY_SEPARATOR = " - ";

/** `duration_ms` -> whole seconds for the `#EXTINF` field; unknown durations stay unknown. */
export function durationMsToSeconds(durationMs: number | null | undefined): number | null {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return null;
  return Math.round(durationMs / 1000);
}

/** `214,Artist - Title` -> duration/artist/title. Tolerant of attributes and missing commas. */
function parseExtinf(payload: string): Pick<M3uEntry, "durationSec" | "artist" | "title"> {
  const comma = payload.indexOf(",");
  const durationPart = comma === -1 ? payload : payload.slice(0, comma);
  const display = comma === -1 ? "" : payload.slice(comma + 1).trim();
  const rawSeconds = Number.parseInt(durationPart.trim().split(/\s+/)[0] ?? "", 10);
  const durationSec = Number.isFinite(rawSeconds) && rawSeconds >= 0 ? rawSeconds : null;

  if (display.length === 0) return { durationSec, artist: "", title: "" };
  const separator = display.indexOf(DISPLAY_SEPARATOR);
  if (separator === -1) return { durationSec, artist: "", title: display };
  return {
    durationSec,
    artist: display.slice(0, separator).trim(),
    title: display.slice(separator + DISPLAY_SEPARATOR.length).trim(),
  };
}

/** Resolves one path line. Relative paths are resolved against the playlist's directory. */
function resolveEntryPath(rawPath: string, baseDir: string): string {
  const text = rawPath.trim();
  // file:// URLs are how several tools write local entries; decode them to the plain
  // path the index stores (other schemes stay verbatim — they are streams, not files).
  if (/^file:/i.test(text)) {
    try {
      return normalize(fileURLToPath(text));
    } catch {
      return text;
    }
  }
  if (URL_SCHEME.test(text)) return text;
  if (isAbsolute(text)) return normalize(text);
  return normalize(resolve(baseDir, text));
}

/**
 * Parses m3u text. Never throws on malformed lines: metadata for a path line is the most
 * recent `#EXTINF`, and unrecognised `#` lines are comments (docs M4 tolerance rules).
 */
export function parseM3u(text: string, options: M3uParseOptions): M3uEntry[] {
  const entries: M3uEntry[] = [];
  let pending: Pick<M3uEntry, "durationSec" | "artist" | "title"> | null = null;

  const body = text.startsWith(BOM) ? text.slice(BOM.length) : text;
  for (const rawLine of body.split(/\r\n|\n|\r/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("#")) {
      if (EXT_M3U.test(trimmed)) continue;
      if (EXTINF_PREFIX_RE.test(trimmed)) pending = parseExtinf(trimmed.slice(EXTINF_PREFIX.length));
      continue;
    }
    const rawPath = rawLine;
    entries.push({
      path: resolveEntryPath(rawPath, options.baseDir),
      durationSec: pending?.durationSec ?? null,
      artist: pending?.artist ?? "",
      title: pending?.title ?? "",
      rawPath,
    });
    pending = null;
  }
  return entries;
}

/** `Artist - Title`, or just `Title` when there is no artist. Never contains line breaks. */
function formatDisplay(artist: string, title: string): string {
  const cleanArtist = artist.replace(/[\r\n]+/g, " ").trim();
  const cleanTitle = title.replace(/[\r\n]+/g, " ").trim();
  if (cleanArtist.length === 0) return cleanTitle;
  if (cleanTitle.length === 0) return cleanArtist;
  return `${cleanArtist}${DISPLAY_SEPARATOR}${cleanTitle}`;
}

/** Serializes entries to an UTF-8 m3u document (CRLF by default). */
export function serializeM3u(entries: readonly M3uEntry[], options: M3uSerializeOptions = {}): string {
  const eol = options.eol ?? "\r\n";
  const lines: string[] = ["#EXTM3U"];
  for (const entry of entries) {
    const display = formatDisplay(entry.artist, entry.title);
    const seconds = entry.durationSec === null ? -1 : Math.max(0, Math.trunc(entry.durationSec));
    // A plain path-only entry (imported plain m3u) stays path-only on re-export.
    if (display.length > 0 || entry.durationSec !== null) {
      lines.push(`#EXTINF:${seconds},${display}`);
    }
    lines.push(entry.rawPath ?? entry.path);
  }
  const document = lines.join(eol);
  return options.trailingNewline === false ? document : document + eol;
}

/** Builds serializer entries from indexed track metadata (the export path). */
export function entriesFromTracks(tracks: readonly M3uTrackInput[]): M3uEntry[] {
  return tracks.map((track) => ({
    path: track.path,
    durationSec: durationMsToSeconds(track.durationMs),
    artist: track.artist ?? "",
    title: track.title,
  }));
}
