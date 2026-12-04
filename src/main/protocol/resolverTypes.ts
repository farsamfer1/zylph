/**
 * The protocol seam between main and the renderer's media URLs.
 *
 * `resolve` maps a protocol host + id to an absolute file path, or `null` when the id does
 * not correspond to a readable file. The host must stay part of the signature: track ids and
 * art ids come from different tables and may collide (`track/5` is an audio file, `art/5` is
 * a cached JPEG). The M2 wiring installs a dev resolver (serving track files under
 * `ZYLP_MEDIA_ROOT`); M3 swaps in the DB-backed resolver — the handler, engine and UI are
 * identical for both.
 */
import type { MediaHost } from "../../shared/media";

/**
 * Returns the absolute path for a media id (a decimal string matching `MEDIA_ID_PATTERN`),
 * or `null`. Throws `MediaAccessDeniedError` when the id exists but resolves outside the
 * resolver's allow-list (the handler answers 403 in that case).
 */
export type MediaResolver = (host: MediaHost, id: string) => string | null;
