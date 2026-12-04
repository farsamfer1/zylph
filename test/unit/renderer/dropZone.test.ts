/**
 * Dropped-file path resolution: a drop may contain directories, unsupported items or files the
 * preload cannot map to a path. Only usable absolute paths may reach `roots.add`.
 */
import { describe, expect, it } from "vitest";
import { droppedFilePaths } from "../../../src/renderer/lib/dropFiles";

const file = (name: string): File => ({ name }) as unknown as File;
const resolveNamed = (paths: Record<string, string>): ((file: File) => string | null) =>
  (file) => paths[file.name] ?? null;

describe("droppedFilePaths", () => {
  it("keeps every resolvable path in drop order", () => {
    const paths = droppedFilePaths(
      [file("a.mp3"), file("b.flac")],
      resolveNamed({ "a.mp3": "/music/a.mp3", "b.flac": "/music/b.flac" }),
    );
    expect(paths).toEqual(["/music/a.mp3", "/music/b.flac"]);
  });

  it("drops empty, null and throwing results", () => {
    const paths = droppedFilePaths([file("a"), file("b"), file("c")], (item) => {
      if (item.name === "b") throw new Error("no path");
      return null;
    });
    expect(paths).toEqual([]);
  });

  it("keeps the resolvable items when a sibling fails", () => {
    const paths = droppedFilePaths([file("ok"), file("bad")], (item) =>
      item.name === "ok" ? "/music/ok.ogg" : undefined,
    );
    expect(paths).toEqual(["/music/ok.ogg"]);
  });
});
