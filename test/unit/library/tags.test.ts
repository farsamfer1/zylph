import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { IAudioMetadata } from "music-metadata";
import {
  AUDIO_EXTENSION_SET,
  capString,
  codecFromPath,
  MAX_ART_BYTES,
  MAX_TAG_STRING,
  normalizeTags,
  parseTrackTags,
  TagParseError,
} from "../../../src/main/library/tags";
import { createTempWorkspace } from "../../fixtures/harness";
import { buildWavBytes, RTL_TITLES, TINY_ART_JPEG, UNICODE_TITLES, writeWavTrack } from "../../fixtures/makeLibrary";

function fakeMetadata(overrides: {
  format?: Record<string, unknown>;
  common?: Record<string, unknown>;
}): IAudioMetadata {
  return {
    format: { duration: 180.5, codec: "FLAC", container: "FLAC", lossless: true, sampleRate: 44100, numberOfChannels: 2, bitsPerSample: 16, bitrate: 900_000, ...overrides.format },
    common: { trackNumber: 3, discNumber: 1, year: 2019, title: "Glass", ...overrides.common },
    native: {},
    quality: { warnings: [] },
  } as unknown as IAudioMetadata;
}

describe("tag normalisation", () => {
  it("maps formats, extensions and codecs", () => {
    expect(codecFromPath("/a/B.FLAC")).toBe("flac");
    expect(codecFromPath("/a/b.mp3")).toBe("mp3");
    expect(codecFromPath("/a/b.opus")).toBe("opus");
    expect(codecFromPath("/a/b.oga")).toBe("ogg");
    expect(codecFromPath("/a/b.m4b")).toBe("m4a");
    expect(codecFromPath("/a/b.aiff")).toBe("other");
    expect(AUDIO_EXTENSION_SET.has(".wav")).toBe(true);
    expect(AUDIO_EXTENSION_SET.has(".txt")).toBe(false);
  });

  it("caps and collapses display strings", () => {
    expect(capString("  a   b  ")).toBe("a b");
    expect(capString(undefined)).toBe("");
    expect(capString("x".repeat(MAX_TAG_STRING + 10))).toHaveLength(MAX_TAG_STRING);
  });

  it("normalises a full tag set, including ReplayGain and sorting keys", () => {
    const tags = normalizeTags(
      fakeMetadata({
        common: {
          title: "The Glass",
          artist: "Hania Rani",
          album: "Esja",
          albumArtist: "Hania Rani",
          trackNumber: 2,
          discNumber: 1,
          year: 2019,
          replayGainTrackGain: { dB: -7.25, ratio: 0.18 },
          replayGainAlbumGain: { dB: -6.5, ratio: 0.21 },
        },
      }),
      "/music/02 glass.flac",
    );
    expect(tags).toMatchObject({
      title: "The Glass",
      titleSort: "glass",
      artistName: "Hania Rani",
      albumTitle: "Esja",
      albumArtistName: "Hania Rani",
      trackNo: 2,
      discNo: 1,
      year: 2019,
      durationMs: 180_500,
      codec: "flac",
      bitrateKbps: 900,
      sampleRate: 44_100,
      channels: 2,
      bitDepth: 16,
      isLossless: true,
      gainTrackDb: -7.25,
      gainAlbumDb: -6.5,
      picture: null,
    });
  });

  it("falls back to the file name for a missing title and drops invalid numbers", () => {
    const tags = normalizeTags(
      fakeMetadata({ common: { title: undefined, year: 0, trackNumber: -2 } }),
      "/music/Some Song.flac",
    );
    expect(tags.title).toBe("Some Song");
    expect(tags.year).toBeNull();
    expect(tags.trackNo).toBeNull();
    expect(tags.artistName).toBe("");
    expect(tags.albumTitle).toBe("");
    expect(tags.albumArtistName).toBeNull();
  });

  it("rejects files without audio or with an unusable duration", () => {
    expect(() => normalizeTags(fakeMetadata({ format: { hasAudio: false } }), "/a.flac")).toThrow(TagParseError);
    try {
      normalizeTags(fakeMetadata({ format: { hasAudio: false } }), "/a.flac");
    } catch (error) {
      expect((error as TagParseError).reason).toBe("no-audio");
    }
    for (const duration of [0, -1, Number.NaN, undefined]) {
      try {
        normalizeTags(fakeMetadata({ format: { duration } }), "/a.flac");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(TagParseError);
        expect((error as TagParseError).reason).toBe("zero-duration");
      }
    }
  });

  it("caps embedded art at 8 MB and ignores non-image payloads", () => {
    const huge = new Uint8Array(MAX_ART_BYTES + 1);
    expect(normalizeTags(fakeMetadata({ common: { picture: [{ format: "image/jpeg", data: huge }] } }), "/a.flac").picture).toBeNull();
    expect(
      normalizeTags(fakeMetadata({ common: { picture: [{ format: "text/plain", data: TINY_ART_JPEG }] } }), "/a.flac").picture,
    ).toBeNull();
    const picture = normalizeTags(
      fakeMetadata({ common: { picture: [{ format: "image/jpeg", data: TINY_ART_JPEG }] } }),
      "/a.flac",
    ).picture;
    expect(picture?.mime).toBe("image/jpeg");
    expect(picture?.bytes.byteLength).toBe(TINY_ART_JPEG.byteLength);
  });
});

describe("parseTrackTags against real files", () => {
  it("parses unicode/RTL tags and embedded art from a WAV fixture", async () => {
    const workspace = await createTempWorkspace();
    try {
      const unicodePath = join(workspace.root, "unícode — Ágætis.wav");
      await writeWavTrack(unicodePath, {
        title: UNICODE_TITLES[0],
        artist: "Sigur Rós",
        album: "Ágætis byrjun",
        albumArtist: "Sigur Rós",
        trackNo: 1,
        year: 1999,
        durationSeconds: 0.2,
        gainTrackDb: -9.5,
        art: TINY_ART_JPEG,
      });
      const tags = await parseTrackTags(unicodePath);
      expect(tags.title).toBe(UNICODE_TITLES[0]);
      expect(tags.artistName).toBe("Sigur Rós");
      expect(tags.albumTitle).toBe("Ágætis byrjun");
      expect(tags.albumArtistName).toBe("Sigur Rós");
      expect(tags.durationMs).toBe(200);
      expect(tags.codec).toBe("wav");
      expect(tags.isLossless).toBe(true);
      expect(tags.gainTrackDb).toBeCloseTo(-9.5, 2);
      expect(tags.picture?.mime).toBe("image/jpeg");
      expect(tags.picture?.bytes.byteLength).toBe(TINY_ART_JPEG.byteLength);

      const rtlPath = join(workspace.root, "rtl.wav");
      await writeWavTrack(rtlPath, {
        title: RTL_TITLES[0],
        artist: "فيروز",
        album: "موسيقى الليل",
        durationSeconds: 0.2,
      });
      const rtl = await parseTrackTags(rtlPath);
      expect(rtl.title).toBe(RTL_TITLES[0]);
      expect(rtl.artistName).toBe("فيروز");
    } finally {
      await workspace.cleanup();
    }
  });

  it("reports corrupt and unreadable files as counted skip reasons", async () => {
    const workspace = await createTempWorkspace();
    try {
      const garbagePath = join(workspace.root, "garbage.mp3");
      await writeFile(garbagePath, Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 1, 2, 3, 4]));
      await expect(parseTrackTags(garbagePath)).rejects.toMatchObject({ reason: "corrupt" });

      const zeroDuration = join(workspace.root, "empty-data.wav");
      const format = Buffer.alloc(16);
      format.writeUInt16LE(1, 0);
      format.writeUInt16LE(1, 2);
      format.writeUInt32LE(44100, 4);
      format.writeUInt32LE(88200, 8);
      format.writeUInt16LE(2, 12);
      format.writeUInt16LE(16, 14);
      const body = Buffer.concat([
        Buffer.from("WAVE", "latin1"),
        Buffer.from("fmt ", "latin1"),
        Buffer.from([16, 0, 0, 0]),
        format,
        Buffer.from("data", "latin1"),
        Buffer.from([0, 0, 0, 0]),
      ]);
      const riff = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([body.length & 0xff, 0, 0, 0]), body]);
      await writeFile(zeroDuration, riff);
      await expect(parseTrackTags(zeroDuration)).rejects.toMatchObject({ reason: "zero-duration" });

      await expect(parseTrackTags(join(workspace.root, "missing.wav"))).rejects.toMatchObject({
        reason: "unreadable",
      });
      const unreadable = join(workspace.root, "locked.wav");
      await writeWavTrack(unreadable, { title: "Locked", artist: "Nobody", album: "Locked", durationSeconds: 0.1 });
      await (await import("node:fs/promises")).chmod(unreadable, 0o000);
      if (process.getuid?.() !== 0) {
        await expect(parseTrackTags(unreadable)).rejects.toMatchObject({ reason: "unreadable" });
      }
      await (await import("node:fs/promises")).chmod(unreadable, 0o644);
    } finally {
      await workspace.cleanup();
    }
  });

  it("keeps the fixture WAV header stable (deterministic generator)", () => {
    const spec = { title: "Deterministic", artist: "A", album: "B", durationSeconds: 0.1 };
    expect(buildWavBytes(spec)).toEqual(buildWavBytes(spec));
    const workspaceNotNeeded = 0;
    expect(workspaceNotNeeded).toBe(0);
  });
});
