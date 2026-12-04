/**
 * The `zylph-media://` request handler: (host, id) -> allow-listed absolute path -> HTTP
 * response (URL grammar lives in `src/shared/media.ts`).
 * The host is passed to the resolver because `track/5` and `art/5` are different files.
 *
 * Deliberately free of Electron: it takes a standard `Request` and returns a standard
 * `Response`, so it can be unit-tested against temp files in plain Node
 * (`test/unit/audio/mediaHandler.test.ts`) and is wired to `protocol.handle` by the thin
 * `mediaProtocol.ts`. Nothing here ever puts a filesystem path in a body or header.
 *
 * Responses:
 *   200 whole file (no Range), 206 single range, 416 range past EOF, 404 unknown id,
 *   403 resolver said "inside my namespace but outside the allow-list", 405 non-GET/HEAD.
 */
import { createReadStream, promises as fs } from "node:fs";
import { Readable } from "node:stream";
import { mediaMimeTypeForPath, parseMediaUrl } from "../../shared/media";
import type { MediaResolver } from "./resolverTypes";
import { byteRangeLength, formatContentRange, formatUnsatisfiableRange, parseRangeHeader } from "./range";

/** Resolver contract (re-exported here so callers only import one module). */
export type { MediaResolver } from "./resolverTypes";

/**
 * Thrown by a resolver that found the id but determined the file is outside whatever
 * allow-list it enforces (a scan root, the art cache). Produces `403`, never a 404:
 * "exists but you may not read it" must not look like "does not exist".
 */
export class MediaAccessDeniedError extends Error {
  override readonly name = "MediaAccessDeniedError";

  constructor() {
    super("media path outside the allow-list");
  }
}

/** All responses carry CORS so a `crossOrigin="anonymous"` media element is not tainted (§2.1.6). */
const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type",
  "Timing-Allow-Origin": "*",
};

const MEDIA_HEADERS: Readonly<Record<string, string>> = {
  "Accept-Ranges": "bytes",
  // Local files change under us (rescan, tag edit later); never let Chromium cache a stale body.
  "Cache-Control": "no-store",
};

const TEXT_MIME = "text/plain; charset=utf-8";
const MAX_CHUNK = 1024 * 1024;

export interface MediaHandlerOptions {
  /** Debug sink; defaults to silence. Never receives a path. */
  log?: (line: string) => void;
}

export type MediaRequestHandler = (request: Request) => Promise<Response>;

/** Builds the handler Chromium talks to for every `zylph-media://` request. */
export function createMediaHandler(resolve: MediaResolver, options: MediaHandlerOptions = {}): MediaRequestHandler {
  const log = options.log ?? (() => {});
  return async function handleMediaRequest(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return plainText(405, "Method Not Allowed", { Allow: "GET, HEAD" }, false);
    }

    const parsed = parseMediaUrl(request.url);
    if (!parsed.ok) {
      log(`media 404 (${parsed.reason})`);
      return plainText(404, "Not Found");
    }

    let filePath: string | null;
    try {
      filePath = resolve(parsed.host, parsed.id);
    } catch (error) {
      if (error instanceof MediaAccessDeniedError) {
        log(`media 403 (${parsed.host}/${parsed.id})`);
        return plainText(403, "Forbidden");
      }
      log(`media 500 (resolver threw for ${parsed.host}/${parsed.id})`);
      return plainText(500, "Internal Server Error");
    }
    if (filePath === null) {
      log(`media 404 (${parsed.host}/${parsed.id} unresolved)`);
      return plainText(404, "Not Found");
    }

    // Symlinks are resolved before stat/allow decisions so an escaping link cannot be served.
    // The resolver is expected to have enforced its own allow-list already; this second
    // realpath only makes the stat/open pair race-free for paths returned verbatim.
    let realPath: string;
    let size: number;
    try {
      realPath = await fs.realpath(filePath);
      const stat = await fs.stat(realPath);
      if (!stat.isFile()) throw new Error("not a regular file");
      size = stat.size;
    } catch {
      log(`media 404 (${parsed.host}/${parsed.id} unavailable)`);
      return plainText(404, "Not Found");
    }

    const mime = mediaMimeTypeForPath(realPath);
    const range = parseRangeHeader(request.headers.get("range"), size);

    if (range.kind === "unsatisfiable") {
      log(`media 416 (${parsed.host}/${parsed.id}, size ${size})`);
      return new Response(null, {
        status: 416,
        headers: {
          ...CORS_HEADERS,
          ...MEDIA_HEADERS,
          "Content-Range": formatUnsatisfiableRange(size),
          "Content-Type": TEXT_MIME,
        },
      });
    }

    if (range.kind === "satisfiable") {
      const length = byteRangeLength(range.range);
      const headers: Record<string, string> = {
        ...CORS_HEADERS,
        ...MEDIA_HEADERS,
        "Content-Range": formatContentRange(range.range, size),
        "Content-Length": String(length),
        "Content-Type": mime,
      };
      if (method === "HEAD") return new Response(null, { status: 206, headers });
      const body = Readable.toWeb(createReadStream(realPath, { start: range.range.start, end: range.range.end }));
      return new Response(body as unknown as ReadableStream, { status: 206, headers });
    }

    // No range, or a Range this server does not implement: the whole file with a 200.
    const headers: Record<string, string> = {
      ...CORS_HEADERS,
      ...MEDIA_HEADERS,
      "Content-Length": String(size),
      "Content-Type": mime,
    };
    if (method === "HEAD") return new Response(null, { status: 200, headers });
    const body = Readable.toWeb(createReadStream(realPath, { highWaterMark: MAX_CHUNK }));
    return new Response(body as unknown as ReadableStream, { status: 200, headers });
  };
}

function plainText(
  status: number,
  message: string,
  extraHeaders: Readonly<Record<string, string>> = {},
  includeCors = true,
): Response {
  return new Response(`${message}\n`, {
    status,
    headers: {
      ...(includeCors ? CORS_HEADERS : {}),
      "Content-Type": TEXT_MIME,
      "Content-Length": String(Buffer.byteLength(`${message}\n`)),
      ...extraHeaders,
    },
  });
}
