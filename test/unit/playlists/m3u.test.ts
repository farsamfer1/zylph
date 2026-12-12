import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  durationMsToSeconds,
  entriesFromTracks,
  parseM3u,
  serializeM3u,
  type M3uEntry,
} from "../../../src/main/playlists/m3u";

/**
 * M4 acceptance: "m3u round-trip is byte-stable for a 500-entry
 * playlist including unicode paths." These tests own the format layer; the DB/IPC layer
 * only supplies indexed paths and durations.
 */

const workspaces: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zylph-m3u-"));
  workspaces.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const UNICODE_DIRS = [
  "esja",
  "موسیقی/هانیه رضایی",
  "曲/夜明け",
  "מוזיקה/שירים",
  "🎧/emoji",
  "Ünïcode/NFC",
];
const ARTISTS = ["Hania Rani", "هانیه رضایی", "曲線美", "עידן רייכל", "A - B", "", "🎵 Artist"];
const TITLES = ["Glass", "قطعهٔ اول", "夜明け", "שיר אהבה", "Hello - World", "🎧 Untitled", "Cafe\u0301"];

function buildUnicodePlaylist(count: number): M3uEntry[] {
  const entries: M3uEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    const dir = UNICODE_DIRS[index % UNICODE_DIRS.length] ?? "esja";
    const artist = ARTISTS[index % ARTISTS.length] ?? "";
    const title = TITLES[index % TITLES.length] ?? "Untitled";
    entries.push({
      path: `/music/${dir}/${String(index).padStart(4, "0")}-unicode.flac`,
      durationSec: 100 + (index % 400),
      artist,
      title,
    });
  }
  return entries;
}

describe("serializeM3u", () => {
  it("writes the documented UTF-8 form with CRLF and a trailing line break", () => {
    const text = serializeM3u([
      { path: "/music/Esja/01 Leaving.flac", durationSec: 200, artist: "Hania Rani", title: "Leaving" },
      { path: "/music/solo.flac", durationSec: null, artist: "", title: "" },
    ]);
    expect(text).toBe(
      "#EXTM3U\r\n" +
        "#EXTINF:200,Hania Rani - Leaving\r\n" +
        "/music/Esja/01 Leaving.flac\r\n" +
        // No metadata and unknown duration -> path-only, nothing invented.
        "/music/solo.flac\r\n",
    );
    expect(text.startsWith("\uFEFF")).toBe(false);
    expect(Buffer.from(text, "utf8").toString("utf8")).toBe(text);
  });

  it("supports LF output and drops the trailing break on request", () => {
    const text = serializeM3u([{ path: "/a.flac", durationSec: 1, artist: "", title: "" }], {
      eol: "\n",
      trailingNewline: false,
    });
    expect(text).toBe("#EXTM3U\n#EXTINF:1,\n/a.flac");
  });

  it("never lets a line break in metadata corrupt the file", () => {
    const text = serializeM3u([{ path: "/a.flac", durationSec: 1, artist: "A\nB", title: "C\r\nD" }]);
    const lines = text.split("\r\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe("#EXTINF:1,A B - C D");
  });

  it("builds entries from indexed track metadata (seconds round, unknown stays -1)", () => {
    const entries = entriesFromTracks([
      { path: "/a.flac", title: "Alpha", artist: "Solo", durationMs: 240_500 },
      { path: "/b.flac", title: "Beta", durationMs: null },
      { path: "/c.flac", title: "Gamma", artist: null, durationMs: 0 },
    ]);
    expect(entries[0]?.durationSec).toBe(241);
    expect(entries[1]?.durationSec).toBeNull();
    expect(serializeM3u(entries)).toContain("#EXTINF:241,Solo - Alpha\r\n/a.flac");
    expect(serializeM3u(entries)).toContain("#EXTINF:-1,Beta\r\n/b.flac");
    expect(serializeM3u(entries)).toContain("#EXTINF:0,Gamma\r\n/c.flac");
  });

  it("maps duration_ms to whole seconds without inventing values", () => {
    expect(durationMsToSeconds(240_000)).toBe(240);
    expect(durationMsToSeconds(240_499)).toBe(240);
    expect(durationMsToSeconds(240_500)).toBe(241);
    expect(durationMsToSeconds(null)).toBeNull();
    expect(durationMsToSeconds(-5)).toBeNull();
    expect(durationMsToSeconds(Number.NaN)).toBeNull();
  });
});

describe("parseM3u", () => {
  it("parses absolute paths and the EXTINF duration/artist/title", () => {
    const entries = parseM3u(
      "#EXTM3U\n#EXTINF:214,Hania Rani - Glass\n/music/Esja/02-glass.flac\n",
      { baseDir: "/library" },
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      path: "/music/Esja/02-glass.flac",
      durationSec: 214,
      artist: "Hania Rani",
      title: "Glass",
      rawPath: "/music/Esja/02-glass.flac",
    });
  });

  it("resolves relative paths against the playlist file's directory", () => {
    const entries = parseM3u(
      "#EXTM3U\n#EXTINF:10,A - B\n../music/موسیقی/۰۱-قطعه.flac\ntrack.flac\n",
      { baseDir: "/home/user/playlists" },
    );
    expect(entries.map((entry) => entry.path)).toEqual([
      "/home/user/music/موسیقی/۰۱-قطعه.flac",
      "/home/user/playlists/track.flac",
    ]);
    expect(entries[0]?.rawPath).toBe("../music/موسیقی/۰۱-قطعه.flac");
  });

  it("tolerates CRLF, CR, a BOM, comments and unknown EXTINF attributes", () => {
    const text =
      "\uFEFF#EXTM3U\r\n" +
      "# a comment\r\n" +
      '#EXTINF:123 tvg-id="x" group-title="y",Artist - Title\r\n' +
      "/music/a.flac\r\n" +
      "#EXTINF:9,Second\r/music/b.flac\r";
    const entries = parseM3u(text, { baseDir: "/library" });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ durationSec: 123, artist: "Artist", title: "Title" });
    expect(entries[1]).toMatchObject({ path: "/music/b.flac", durationSec: 9, title: "Second" });
  });

  it("treats -1 / junk durations as unknown", () => {
    const entries = parseM3u("#EXTINF:-1,Unknown\n/a.flac\n#EXTINF:abc,Weird\n/b.flac\n", {
      baseDir: "/library",
    });
    expect(entries.map((entry) => entry.durationSec)).toEqual([null, null]);
    expect(entries[1]?.title).toBe("Weird");
  });

  it("reads a plain path list (no EXTM3U/EXTINF) and keeps it path-only on re-export", () => {
    const text = "/music/a.flac\n/music/b.flac\n";
    const entries = parseM3u(text, { baseDir: "/library" });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ durationSec: null, artist: "", title: "" });
    // The header is added, but no metadata is invented for entries that had none.
    expect(serializeM3u(entries)).toBe("#EXTM3U\r\n/music/a.flac\r\n/music/b.flac\r\n");
  });

  it("ignores EXTINF metadata that has no following path", () => {
    const entries = parseM3u("#EXTM3U\n#EXTINF:10,A - B\n", { baseDir: "/library" });
    expect(entries).toEqual([]);
  });

  it("keeps URLs verbatim instead of resolving them against the playlist directory", () => {
    const entries = parseM3u("#EXTM3U\nhttps://example.invalid/stream.mp3\n", { baseDir: "/library" });
    expect(entries[0]?.path).toBe("https://example.invalid/stream.mp3");
  });

  it("decodes file:// URLs to the local paths the index stores", () => {
    const entries = parseM3u("#EXTM3U\nfile:///music/esja/01-leaving.flac\nfile:///music/my%20song.flac\n", {
      baseDir: "/library",
    });
    expect(entries.map((entry) => entry.path)).toEqual(["/music/esja/01-leaving.flac", "/music/my song.flac"]);
  });
});

describe("m3u round-trip", () => {
  it("is byte-identical for a 500-entry unicode/RTL playlist written to a file", () => {
    const dir = tempDir();
    const filePath = join(dir, "playlist.m3u");
    const entries = buildUnicodePlaylist(500);

    const firstPass = Buffer.from(serializeM3u(entries), "utf8");
    writeFileSync(filePath, firstPass);

    const readBack = readFileSync(filePath);
    const reparsed = parseM3u(readBack.toString("utf8"), { baseDir: dirname(filePath) });
    expect(reparsed).toHaveLength(500);

    const secondPass = Buffer.from(serializeM3u(reparsed), "utf8");
    expect(secondPass.equals(readBack)).toBe(true);

    // Order, paths and metadata survive the round trip (artists/titles without " - "
    // inside them round-trip field-for-field; the rest is proven by byte equality).
    expect(reparsed.map((entry) => entry.path)).toEqual(entries.map((entry) => entry.path));
    expect(reparsed.map((entry) => entry.durationSec)).toEqual(entries.map((entry) => entry.durationSec));
    for (let index = 0; index < entries.length; index += 1) {
      const original = entries[index];
      const parsed = reparsed[index];
      if (!original || !parsed) throw new Error("missing entry");
      const expectedArtist = original.artist.includes(" - ") ? original.artist.split(" - ")[0] : original.artist;
      expect(parsed.artist).toBe(expectedArtist);
    }
  });

  it("is byte-identical when re-serializing an imported file with relative paths", () => {
    const fixture =
      "#EXTM3U\r\n" +
      "#EXTINF:214,هانیه رضایی - قطعهٔ اول\r\n" +
      "موسیقی/۰۱-قطعه.flac\r\n" +
      "#EXTINF:180,曲線美 - 夜明け\r\n" +
      "曲/夜明け.flac\r\n" +
      "#EXTINF:95,- מוזיקה\r\n" +
      "מוזיקה/שיר.flac\r\n" +
      "#EXTINF:10,Hania Rani - Glass\r\n" +
      "../esja/02-glass.flac\r\n";
    const parsed = parseM3u(fixture, { baseDir: "/home/user/playlists" });
    expect(parsed.map((entry) => entry.path)).toEqual([
      "/home/user/playlists/موسیقی/۰۱-قطعه.flac",
      "/home/user/playlists/曲/夜明け.flac",
      "/home/user/playlists/מוזיקה/שיר.flac",
      "/home/user/esja/02-glass.flac",
    ]);
    expect(serializeM3u(parsed)).toBe(fixture);
  });

  it("keeps LF input stable when the caller picks LF output", () => {
    const entries = buildUnicodePlaylist(20);
    const lf = serializeM3u(entries, { eol: "\n" });
    const reparsed = parseM3u(lf, { baseDir: "/music" });
    expect(serializeM3u(reparsed, { eol: "\n" })).toBe(lf);
  });
});
