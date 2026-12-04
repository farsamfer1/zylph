/**
 * The `zylph-media://` handler against real temp files and real `Request`/`Response`
 *.
 * No Electron in this test: `protocol.handle` is nothing but this function.
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MediaAccessDeniedError,
  createMediaHandler,
  type MediaResolver,
} from "../../../src/main/protocol/mediaHandler";

const BODY = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));

let root: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "zylph-handler-"));
  file = join(root, "track.wav");
  writeFileSync(file, BODY);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const resolverFor = (path: string | null): MediaResolver => () => path;

/** Records the host/id the handler handed to the resolver (the track/art collision guard). */
function recordingResolver(path: string | null): { resolver: MediaResolver; calls: Array<[string, string]> } {
  const calls: Array<[string, string]> = [];
  const resolver: MediaResolver = (host, id) => {
    calls.push([host, id]);
    return path;
  };
  return { resolver, calls };
}

async function request(handler: ReturnType<typeof createMediaHandler>, pathAndQuery: string, init?: RequestInit) {
  return handler(new Request(`zylph-media://track/${pathAndQuery}`, init));
}

function expectNoPathLeak(body: string): void {
  expect(body).not.toContain(root);
  expect(body).not.toMatch(/\/(?:home|tmp|Users|var)\//);
}

describe("GET without Range", () => {
  it("serves the whole file as 200 with media headers and CORS", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const response = await request(handler, "1");
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBe(BODY.length);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("Content-Range");
    expect(response.headers.get("content-range")).toBeNull();
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(BODY)).toBe(true);
  });

  it("answers HEAD with the same headers and no body", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const response = await request(handler, "1", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBe(BODY.length);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });
});

describe("Range requests", () => {
  it("answers 206 with exactly the requested bytes and a sane Content-Range", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const response = await request(handler, "1", { headers: { Range: "bytes=10-19" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 10-19/${BODY.length}`);
    expect(Number(response.headers.get("content-length"))).toBe(10);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.equals(BODY.subarray(10, 20))).toBe(true);
  });

  it("supports open-ended, suffix and clamped ranges", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const openEnded = await request(handler, "1", { headers: { Range: "bytes=990-" } });
    expect(openEnded.status).toBe(206);
    expect(openEnded.headers.get("content-range")).toBe(`bytes 990-999/${BODY.length}`);
    const suffix = await request(handler, "1", { headers: { Range: "bytes=-4" } });
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer()).equals(BODY.subarray(-4))).toBe(true);
    const clamped = await request(handler, "1", { headers: { Range: "bytes=900-99999" } });
    expect(clamped.status).toBe(206);
    expect(clamped.headers.get("content-range")).toBe(`bytes 900-999/${BODY.length}`);
  });

  it("answers 416 with `bytes */size` when the range starts past EOF", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const response = await request(handler, "1", { headers: { Range: `bytes=${BODY.length}-` } });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe(`bytes */${BODY.length}`);
    const body = await response.text();
    expectNoPathLeak(body);
  });

  it("ignores a multi-range or malformed Range header and serves 200", async () => {
    const handler = createMediaHandler(resolverFor(file));
    for (const range of ["bytes=0-1,3-4", "bytes=lol", "items=0-1"]) {
      const response = await request(handler, "1", { headers: { Range: range } });
      expect(response.status, range).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).equals(BODY)).toBe(true);
    }
  });

  it("HEAD with a Range answers 206 headers and no body", async () => {
    const handler = createMediaHandler(resolverFor(file));
    const response = await request(handler, "1", { method: "HEAD", headers: { Range: "bytes=0-3" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-3/${BODY.length}`);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });
});

describe("rejections never leak a path", () => {
  it("404s an unresolved id, an unknown host, an invalid id and a non-media path", async () => {
    const handler = createMediaHandler(resolverFor(null));
    for (const url of [
      "zylph-media://track/1",
      "zylph-media://bogus/1",
      "zylph-media://track/0",
      "zylph-media://track/01",
      "zylph-media://track/1/extra",
      "zylph-media://track/1?x=1",
      "zylph-media://art/1",
    ]) {
      const response = await handler(new Request(url));
      expect(response.status, url).toBe(404);
      expectNoPathLeak(await response.text());
    }
  });

  it("404s when the resolver returns a path that is not a readable regular file", async () => {
    mkdirSync(join(root, "dir.wav"));
    for (const path of [join(root, "missing.wav"), join(root, "dir.wav")]) {
      const handler = createMediaHandler(resolverFor(path));
      const response = await request(handler, "1");
      expect(response.status).toBe(404);
      expectNoPathLeak(await response.text());
    }
  });

  it("403s when the resolver reports the path is outside its allow-list, with no path in the body", async () => {
    const handler = createMediaHandler(() => {
      throw new MediaAccessDeniedError();
    });
    const response = await request(handler, "1");
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(root);
  });

  it("passes the protocol host to the resolver (track and art ids must not collide)", async () => {
    const { resolver, calls } = recordingResolver(file);
    const handler = createMediaHandler(resolver);
    await handler(new Request("zylph-media://track/12"));
    await handler(new Request("zylph-media://art/12"));
    expect(calls).toEqual([
      ["track", "12"],
      ["art", "12"],
    ]);
  });

  it("405s every non-GET/HEAD method and says what is allowed", async () => {
    const handler = createMediaHandler(resolverFor(file));
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "PATCH"]) {
      const response = await request(handler, "1", { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow")).toBe("GET, HEAD");
    }
  });
});

describe("edge cases", () => {
  it("serves an empty file as 200/0 and 416s a range on it", async () => {
    const empty = join(root, "empty.flac");
    writeFileSync(empty, Buffer.alloc(0));
    const handler = createMediaHandler(resolverFor(empty));
    const full = await request(handler, "1");
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("0");
    expect(full.headers.get("content-type")).toBe("audio/flac");
    expect((await request(handler, "1", { headers: { Range: "bytes=0-" } })).status).toBe(416);
  });

  it("follows a symlink that stays inside the allow-list and reports the target's bytes", async () => {
    const link = join(root, "alias.mp3");
    symlinkSync(file, link);
    const handler = createMediaHandler(resolverFor(link));
    const response = await request(handler, "1");
    expect(response.status).toBe(200);
    // Content-Type follows the resolved target (the handler stats the realpath), not the link name.
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(Buffer.from(await response.arrayBuffer()).equals(BODY)).toBe(true);
  });

  it("falls back to application/octet-stream for an unknown extension", async () => {
    const odd = join(root, "track.xyz");
    writeFileSync(odd, BODY);
    const handler = createMediaHandler(resolverFor(odd));
    const response = await request(handler, "1");
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
  });
});
