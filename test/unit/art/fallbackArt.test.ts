import { describe, expect, it } from "vitest";
import { coverUri, fallbackArtSeed, fallbackCover } from "../../../src/renderer/art/fallbackArt";

const decode = (uri: string): string =>
  decodeURIComponent(uri.replace("data:image/svg+xml,", ""));

describe("fallback cover art", () => {
  it("is deterministic and self-contained", () => {
    const first = fallbackCover(12_345);
    expect(first).toBe(fallbackCover(12_345));
    expect(first.startsWith("data:image/svg+xml,")).toBe(true);
    const svg = decode(first);
    expect(svg).toContain("<svg");
    expect(svg).toContain('viewBox="0 0 600 600"');
    // No external fetches, no gradients: flat shapes only. (The SVG namespace is the one URL.)
    const body = svg.replace('xmlns="http://www.w3.org/2000/svg"', "");
    expect(body).not.toMatch(/https?:\/\//);
    expect(svg).not.toContain("Gradient");
  });

  it("gives different seeds different covers and never a blank square", () => {
    const covers = new Set(Array.from({ length: 24 }, (_, index) => fallbackCover(index + 1)));
    expect(covers.size).toBeGreaterThan(18);
    for (const seed of [1, 2, 3, 999_999]) {
      const svg = decode(fallbackCover(seed));
      expect(svg).toMatch(/<(rect|circle|path)/);
    }
  });

  it("mixes ids into a non-zero stable seed and only covers art-less rows", () => {
    expect(fallbackArtSeed(0)).not.toBe(0);
    expect(fallbackArtSeed(42)).toBe(fallbackArtSeed(42));
    expect(fallbackArtSeed(42)).not.toBe(fallbackArtSeed(43));
    expect(coverUri(7, 42)).toBe("");
    expect(coverUri(null, 42)).toBe(fallbackCover(fallbackArtSeed(42)));
  });
});
