/**
 * Pure protocol range parser.
 *
 * Chromium may send anything; the handler must never answer a `206` it did not intend,
 * so every malformed shape is pinned here.
 */
import { describe, expect, it } from "vitest";
import {
  byteRangeLength,
  formatContentRange,
  formatUnsatisfiableRange,
  parseRangeHeader,
} from "../../../src/main/protocol/range";

describe("parseRangeHeader", () => {
  it("reports no range when the header is absent or empty", () => {
    expect(parseRangeHeader(null, 1000)).toEqual({ kind: "none" });
    expect(parseRangeHeader(undefined, 1000)).toEqual({ kind: "none" });
    expect(parseRangeHeader("", 1000)).toEqual({ kind: "none" });
  });

  it("parses a closed range, inclusive on both ends", () => {
    expect(parseRangeHeader("bytes=0-99", 1000)).toEqual({ kind: "satisfiable", range: { start: 0, end: 99 } });
    expect(parseRangeHeader("bytes=10-10", 1000)).toEqual({ kind: "satisfiable", range: { start: 10, end: 10 } });
    expect(byteRangeLength({ start: 10, end: 10 })).toBe(1);
  });

  it("parses open-ended and suffix ranges", () => {
    expect(parseRangeHeader("bytes=100-", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 100, end: 999 },
    });
    expect(parseRangeHeader("bytes=-100", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 900, end: 999 },
    });
    // A suffix larger than the file means the whole file (RFC 9110 §14.1.2).
    expect(parseRangeHeader("bytes=-5000", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 0, end: 999 },
    });
  });

  it("clamps a last-byte past EOF instead of 416-ing", () => {
    expect(parseRangeHeader("bytes=900-5000", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 900, end: 999 },
    });
  });

  it("is unsatisfiable when the first byte is at or past EOF, or for suffix 0", () => {
    expect(parseRangeHeader("bytes=1000-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=1000-1005", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=-0", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=-5", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("treats absurdly large offsets as past EOF without precision bugs", () => {
    expect(parseRangeHeader("bytes=999999999999999999999999-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(parseRangeHeader("bytes=0-999999999999999999999999", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 0, end: 999 },
    });
    expect(parseRangeHeader("bytes=-999999999999999999999999", 1000)).toEqual({
      kind: "satisfiable",
      range: { start: 0, end: 999 },
    });
  });

  it("ignores malformed, multi-range and non-bytes headers (answer 200, never a guessed 206)", () => {
    for (const header of [
      "items=0-10",
      "bytes",
      "bytes=",
      "bytes=abc",
      "bytes=1-2-3",
      "bytes=-",
      "bytes=5",
      "bytes=0-1, 4-5",
      "bytes=9-2",
      "bytes=  ",
      "bytes=1.5-2",
    ]) {
      expect(parseRangeHeader(header, 1000), header).toEqual({ kind: "ignored" });
    }
  });

  it("accepts case-insensitive units and optional whitespace", () => {
    expect(parseRangeHeader("Bytes = 5-9", 100)).toEqual({
      kind: "satisfiable",
      range: { start: 5, end: 9 },
    });
  });
});

describe("Content-Range formatting", () => {
  it("formats 206 and 416 headers exactly as the spec says", () => {
    expect(formatContentRange({ start: 0, end: 9 }, 1000)).toBe("bytes 0-9/1000");
    expect(formatContentRange({ start: 999, end: 999 }, 1000)).toBe("bytes 999-999/1000");
    expect(formatUnsatisfiableRange(1000)).toBe("bytes */1000");
  });
});
