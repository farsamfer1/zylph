/**
 * `zylph-media://` URL grammar, keep it pure.
 *
 * The renderer never sees a filesystem path: media is addressed by row id only, and
 * `src/main/protocol/mediaHandler.ts` is the single place that turns an id into bytes.
 * This module is imported by main and the renderer, so it must never import Node,
 * Electron or DOM APIs.
 *
 * Grammar (host selects the kind, no renderer-supplied paths):
 *   zylph-media://track/<trackId>
 *   zylph-media://art/<artId>
 * `<id>` is a positive decimal integer with at most 9 digits (§2.1).
 */
import type { Id } from "./types/common";

export const MEDIA_SCHEME = "zylph-media";

export const MEDIA_HOSTS = ["track", "art"] as const;
export type MediaHost = (typeof MEDIA_HOSTS)[number];

/** Positive integer, no leading zeroes, <= 9 digits (fits every row id in the schema). */
export const MEDIA_ID_PATTERN = /^[1-9][0-9]{0,8}$/;

/** `zylph-media://track/<trackId>` — the only URL an `<audio>` element ever receives. */
export function trackMediaUrl(trackId: Id): string {
  return `${MEDIA_SCHEME}://track/${formatMediaId(trackId)}`;
}

/** `zylph-media://art/<artId>` — cover art for MediaSession / `<img>` (fetch -> blob). */
export function artMediaUrl(artId: Id): string {
  return `${MEDIA_SCHEME}://art/${formatMediaId(artId)}`;
}

/** False for non-integers, <= 0 and numbers that do not fit the protocol's 9-digit id cap. */
export function isValidMediaId(id: number): boolean {
  return Number.isInteger(id) && id > 0 && id <= 999_999_999;
}

export type MediaUrlParseResult =
  | { ok: true; host: MediaHost; id: string }
  | { ok: false; reason: "BAD_URL" | "BAD_HOST" | "BAD_ID" };

const MEDIA_URL_PATTERN = /^zylph-media:\/\/([^/?#]+)\/([^/?#]+)$/;

/**
 * Strict, allocation-free parse of a `zylph-media://` URL. Query strings, fragments,
 * credentials, extra path segments and percent-encoding are all rejected: Chromium is the
 * only caller, and a URL shape the handler did not intend must never reach the resolver.
 */
export function parseMediaUrl(raw: string): MediaUrlParseResult {
  const match = MEDIA_URL_PATTERN.exec(raw);
  if (!match) return { ok: false, reason: "BAD_URL" };
  const host = match[1] as string;
  if (!(MEDIA_HOSTS as readonly string[]).includes(host)) return { ok: false, reason: "BAD_HOST" };
  const id = match[2] as string;
  if (!MEDIA_ID_PATTERN.test(id)) return { ok: false, reason: "BAD_ID" };
  return { ok: true, host: host as MediaHost, id };
}

/** Everything the media handler has to know about a file, keyed by lowercase extension. */
const MEDIA_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  flac: "audio/flac",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/mp4",
  // Art cache entries are always JPEG (§4.3); other image types are accepted defensively.
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

/**
 * Content-Type for a media path. The renderer only ever receives known library files, so an
 * unknown extension is a bug rather than a feature: it is served as `application/octet-stream`
 * instead of being guessed into a codec Chromium would then fail to decode.
 */
export function mediaMimeTypeForPath(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const extension = filePath.slice(dot + 1).toLowerCase();
  return MEDIA_MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

function formatMediaId(id: Id): string {
  if (!isValidMediaId(id)) throw new RangeError(`invalid media id: ${String(id)}`);
  return String(id);
}
