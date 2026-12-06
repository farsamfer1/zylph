import { describe, expect, it } from "vitest";
import { clampMenuPosition } from "../../../src/renderer/lib/menuPosition";

describe("clampMenuPosition", () => {
  it("leaves a menu that fits exactly where it was opened", () => {
    expect(clampMenuPosition(100, 80, 240, 320, { width: 1280, height: 800 })).toEqual({
      x: 100,
      y: 80,
    });
  });

  it("pulls a menu back inside the right and bottom edges", () => {
    expect(clampMenuPosition(1270, 790, 240, 320, { width: 1280, height: 800 })).toEqual({
      x: 1032,
      y: 472,
    });
  });

  it("clamps a menu larger than the viewport to the margin", () => {
    expect(clampMenuPosition(-20, -20, 1400, 900, { width: 1280, height: 800 })).toEqual({
      x: 8,
      y: 8,
    });
  });
});
