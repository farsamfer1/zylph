/**
 * Electron binding for the `zylph-media://` protocol.
 *
 * Two responsibilities, both main-process only:
 *   1. `registerMediaScheme()` — before `app.whenReady()`: privileged scheme so media elements
 *      can stream it, fetch it with CORS, and treat it as a standard origin.
 *   2. `registerMediaProtocol(resolve)` — after ready: `protocol.handle` delegation to the
 *      pure handler. The resolver is the only seam that changes when the DB-backed media
 *      source replaces the M2 dev resolver.
 */
import { protocol } from "electron";
import { MEDIA_SCHEME } from "../../shared/media";
import { createMediaHandler, type MediaResolver } from "./mediaHandler";

/**
 * Must run before the `ready` event. Privileges follow §2.1 exactly: standard + secure URL,
 * fetchable from the renderer (so `fetch(artMediaUrl(id))` works for MediaSession artwork),
 * `stream: true` for progressive media decode, CORS enabled because the media element sets
 * `crossOrigin="anonymous"` and a tainted MediaElementAudioSourceNode would output silence.
 */
export function registerMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
        bypassCSP: false,
        allowServiceWorkers: false,
        codeCache: false,
      },
    },
  ]);
}

/** Must run after the app is ready. `resolve` is the only thing M3 replaces. */
export function registerMediaProtocol(resolve: MediaResolver): void {
  protocol.handle(MEDIA_SCHEME, createMediaHandler(resolve));
}
