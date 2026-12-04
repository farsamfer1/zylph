/**
 * Dev media resolver (M2 seam): deterministic id mapping + a realpath-based allow-list
 *.
 * The symlink escape case is the one a string-prefix check would miss.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaAccessDeniedError } from "../../../src/main/protocol/mediaHandler";
import {
  createDevMediaResolver,
  isPathInsideRoot,
} from "../../../src/main/protocol/devResolver";

let root: string;
let outside: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "zylph-devmedia-")));
  outside = realpathSync(mkdtempSync(join(tmpdir(), "zylph-outside-")));
  writeFileSync(join(root, "b-track.mp3"), "mp3");
  writeFileSync(join(root, "a-track.wav"), "wav");
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "c-track.flac"), "flac");
  writeFileSync(join(root, "notes.txt"), "not media");
  writeFileSync(join(root, ".hidden.mp3"), "hidden");
  writeFileSync(join(root, "cover.jpg"), "jpg");
  writeFileSync(join(outside, "outside.wav"), "outside");
  symlinkSync(join(outside, "outside.wav"), join(root, "z-escape.wav"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("id mapping", () => {
  it("is positional on a sorted walk and skips hidden entries", () => {
    const resolve = createDevMediaResolver(root);
    // Sorted absolute paths: a-track.wav, b-track.mp3, sub/c-track.flac, z-escape.wav.
    expect(resolve("track", "1")).toBe(join(root, "a-track.wav"));
    expect(resolve("track", "2")).toBe(join(root, "b-track.mp3"));
    expect(resolve("track", "3")).toBe(join(root, "sub", "c-track.flac"));
    // Same call again -> cached, same answer.
    expect(resolve("track", "1")).toBe(join(root, "a-track.wav"));
    // The dev resolver does not serve art; that needs the art cache (M3).
    expect(resolve("art", "1")).toBeNull();
  });

  it("returns null for unknown, non-numeric and out-of-range ids", () => {
    const resolve = createDevMediaResolver(root);
    // The file count is 4; id 4 is the escaping symlink (allow-list case above).
    for (const id of ["0", "5", "999", "abc", "1abc", "", "-1", "1.5"]) {
      expect(resolve("track", id), id).toBeNull();
    }
  });
});

describe("allow-list", () => {
  it("403s a symlinked media file that escapes the root", () => {
    const resolve = createDevMediaResolver(root);
    expect(() => resolve("track", "4")).toThrow(MediaAccessDeniedError);
  });

  it("refuses to serve without a configured root", () => {
    expect(createDevMediaResolver(undefined)("track", "1")).toBeNull();
    expect(createDevMediaResolver("")("track", "1")).toBeNull();
    expect(createDevMediaResolver(join(root, "does-not-exist"))("track", "1")).toBeNull();
  });

  it("compares path segments, not prefixes", () => {
    expect(isPathInsideRoot("/music", "/music/a.wav")).toBe(true);
    expect(isPathInsideRoot("/music", "/music/sub/a.wav")).toBe(true);
    expect(isPathInsideRoot("/music", "/music")).toBe(false);
    expect(isPathInsideRoot("/music", "/music2/a.wav")).toBe(false);
    expect(isPathInsideRoot("/music", "/etc/passwd")).toBe(false);
    expect(isPathInsideRoot("/music", "/music/../etc/passwd")).toBe(false);
    expect(isPathInsideRoot("/music", "/music/..foo/a.wav")).toBe(true);
  });
});
