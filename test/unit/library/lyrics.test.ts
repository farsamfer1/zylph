import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseLrc, readLyricsForTrack } from "../../../src/main/library/lyrics";

/** `readLyricsForTrack` refuses sidecars above this (kept in sync with the implementation). */
const MAX_SIDECAR_BYTES = 256 * 1024;

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zylph-lyrics-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("parseLrc", () => {
  it("parses basic timestamps and keeps text verbatim", () => {
    expect(parseLrc("[00:01.00]First line\n[00:02.50]Second line\n")).toEqual([
      { timeMs: 1000, text: "First line" },
      { timeMs: 2500, text: "Second line" },
    ]);
    expect(parseLrc("[00:01.00]two  inner  spaces")).toEqual([
      { timeMs: 1000, text: "two  inner  spaces" },
    ]);
  });

  it("accepts [m:ss] and minutes above 59", () => {
    expect(parseLrc("[1:03]Short\n[100:00.00]Long track")).toEqual([
      { timeMs: 63_000, text: "Short" },
      { timeMs: 6_000_000, text: "Long track" },
    ]);
  });

  it("scales fraction digits as hundredths (1 = tenths, 2 = centiseconds, 3 = ms)", () => {
    expect(parseLrc("[00:12]no fraction")).toEqual([{ timeMs: 12_000, text: "no fraction" }]);
    expect(parseLrc("[00:12.5]tenths")).toEqual([{ timeMs: 12_500, text: "tenths" }]);
    expect(parseLrc("[00:12.50]centiseconds")).toEqual([
      { timeMs: 12_500, text: "centiseconds" },
    ]);
    expect(parseLrc("[00:12.500]milliseconds")).toEqual([
      { timeMs: 12_500, text: "milliseconds" },
    ]);
    expect(parseLrc("[00:12.05]five hundredths")).toEqual([
      { timeMs: 12_050, text: "five hundredths" },
    ]);
    expect(parseLrc("[00:12.005]five ms")).toEqual([{ timeMs: 12_005, text: "five ms" }]);
    // The colon-decimal variant is read exactly like the dot: `[mm:ss:xx]`.
    expect(parseLrc("[00:12:34]colon decimal")).toEqual([
      { timeMs: 12_340, text: "colon decimal" },
    ]);
  });

  it("handles a UTF-8 BOM and CRLF, CR and LF line endings", () => {
    const text = "\uFEFF[00:01.00]One\r\n[00:02.00]Two\r[00:03.00]Three\n[00:04.00]Four";
    expect(parseLrc(text)).toEqual([
      { timeMs: 1000, text: "One" },
      { timeMs: 2000, text: "Two" },
      { timeMs: 3000, text: "Three" },
      { timeMs: 4000, text: "Four" },
    ]);
  });

  it("emits one line per timestamp when a line has several", () => {
    expect(parseLrc("[00:03.00][00:01.00][00:02.00]Chorus")).toEqual([
      { timeMs: 1000, text: "Chorus" },
      { timeMs: 2000, text: "Chorus" },
      { timeMs: 3000, text: "Chorus" },
    ]);
  });

  it("ignores metadata tags instead of turning them into lines", () => {
    const text = [
      "[ar:Some Artist]",
      "[ti:Some Title]",
      "[al:Some Album]",
      "[by:Some Lyricist]",
      "[length:03:45]",
      "[offset:0]",
      "[00:01.00]Actual lyric",
    ].join("\n");
    expect(parseLrc(text)).toEqual([{ timeMs: 1000, text: "Actual lyric" }]);
  });

  it("applies [offset:+/-ms] to every timestamp and clamps at zero", () => {
    expect(parseLrc("[offset:500]\n[00:01.00]Shifted")).toEqual([
      { timeMs: 1500, text: "Shifted" },
    ]);
    expect(parseLrc("[offset:+250]\n[00:01.00]Shifted")).toEqual([
      { timeMs: 1250, text: "Shifted" },
    ]);
    // Negative offsets never produce a negative time.
    expect(parseLrc("[offset:-500]\n[00:00.10]Clamped")).toEqual([
      { timeMs: 0, text: "Clamped" },
    ]);
    // The offset is file-wide even when the tag appears after a line, and later tags win.
    expect(parseLrc("[00:01.00]A\n[offset:100]\n[00:02.00]B\n[offset:1000]")).toEqual([
      { timeMs: 2000, text: "A" },
      { timeMs: 3000, text: "B" },
    ]);
  });

  it("sorts unsorted input ascending and keeps file order for equal times", () => {
    expect(parseLrc("[00:03.00]C\n[00:01.00]A\n[00:02.00]B")).toEqual([
      { timeMs: 1000, text: "A" },
      { timeMs: 2000, text: "B" },
      { timeMs: 3000, text: "C" },
    ]);
    expect(parseLrc("[00:01.00]first\n[00:01.00]second")).toEqual([
      { timeMs: 1000, text: "first" },
      { timeMs: 1000, text: "second" },
    ]);
  });

  it("ignores malformed timestamps without throwing", () => {
    const text = [
      "[99:99.00]seconds out of range",
      "[abc]not a tag",
      "[00:1x]bad fraction",
      "[offset:nope]bad offset",
      "[00:05.00", // unterminated bracket
      "",
      "[00:07.00][bad]kept after a bad stamp",
      "[00:06.00]Good",
    ].join("\n");
    expect(parseLrc(text)).toEqual([
      { timeMs: 6000, text: "Good" },
      { timeMs: 7000, text: "kept after a bad stamp" },
    ]);
  });

  it("returns no lines for empty, blank, BOM-only and metadata-only input", () => {
    expect(parseLrc("")).toEqual([]);
    expect(parseLrc("\uFEFF")).toEqual([]);
    expect(parseLrc("\r\n\r\n  \n")).toEqual([]);
    expect(parseLrc("[ar:Only metadata]\n[ti:Title]")).toEqual([]);
    // A timestamp with no text is still a valid (instrumental/gap) line.
    expect(parseLrc("[00:05.00]")).toEqual([{ timeMs: 5000, text: "" }]);
  });

  it("trims the space after the last timestamp and trailing whitespace", () => {
    expect(parseLrc("[00:01.00]  Spaced text  \n[00:02.00]\tIndented")).toEqual([
      { timeMs: 1000, text: "Spaced text" },
      { timeMs: 2000, text: "Indented" },
    ]);
  });
});

describe("readLyricsForTrack", () => {
  it("reads a real same-basename .lrc sidecar next to the track", async () => {
    await withTempDir(async (dir) => {
      const trackPath = join(dir, "Song (Live).flac");
      await writeFile(trackPath, "");
      await writeFile(
        join(dir, "Song (Live).lrc"),
        "\uFEFF[ar:Artist]\r\n[00:01.00]First\r\n[00:02.50]Second\r\n",
        "utf8",
      );

      const result = await readLyricsForTrack(trackPath);
      expect(result).toEqual({
        fileName: "Song (Live).lrc",
        lines: [
          { timeMs: 1000, text: "First" },
          { timeMs: 2500, text: "Second" },
        ],
      });
      // Only the basename crosses the IPC boundary, never the directory.
      expect(result?.fileName).not.toContain("/");
      expect(result?.fileName).not.toContain(dir);
    });
  });

  it("finds the .LRC casing and prefers .lrc when both exist", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "Upper.LRC"), "[00:01.00]Upper", "utf8");
      expect(await readLyricsForTrack(join(dir, "Upper.mp3"))).toEqual({
        fileName: "Upper.LRC",
        lines: [{ timeMs: 1000, text: "Upper" }],
      });

      await writeFile(join(dir, "Both.lrc"), "[00:01.00]Lower", "utf8");
      await writeFile(join(dir, "Both.LRC"), "[00:01.00]Upper", "utf8");
      expect((await readLyricsForTrack(join(dir, "Both.mp3")))?.fileName).toBe("Both.lrc");
    });
  });

  it("returns null instead of throwing for missing, empty and metadata-only sidecars", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "NoSidecar.mp3"), "");
      expect(await readLyricsForTrack(join(dir, "NoSidecar.mp3"))).toBeNull();

      await writeFile(join(dir, "Empty.mp3"), "");
      await writeFile(join(dir, "Empty.lrc"), "", "utf8");
      expect(await readLyricsForTrack(join(dir, "Empty.mp3"))).toBeNull();

      await writeFile(join(dir, "Meta.mp3"), "");
      await writeFile(join(dir, "Meta.lrc"), "[ar:Artist]\n[ti:Title]\n", "utf8");
      expect(await readLyricsForTrack(join(dir, "Meta.mp3"))).toBeNull();
    });
  });

  it("refuses a sidecar larger than 256 KiB", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "Huge.mp3"), "");
      // Valid first line + padding: if the cap were missing this would parse to one line.
      await writeFile(
        join(dir, "Huge.lrc"),
        `[00:01.00]Hi\n${"x".repeat(MAX_SIDECAR_BYTES)}`,
        "utf8",
      );
      expect(await readLyricsForTrack(join(dir, "Huge.mp3"))).toBeNull();
    });
  });
});
