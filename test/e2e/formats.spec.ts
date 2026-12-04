import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import type { Track } from "../../src/shared/types/track";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * The advertised format matrix: FLAC, MP3, OGG and
 * M4A/AAC are indexed with the right codec, losslessness is reported for FLAC only, the media
 * protocol serves each with the correct Content-Type and byte ranges, and the three formats
 * Chromium decodes unconditionally actually play (position advances) through the real engine.
 */

const CODECS = [
  { file: "01.flac", title: "Lossless One", codec: "flac", lossless: true, mime: "audio/flac", plays: true },
  { file: "02.mp3", title: "Mp3 Two", codec: "mp3", lossless: false, mime: "audio/mpeg", plays: true },
  { file: "03.ogg", title: "Ogg Three", codec: "ogg", lossless: false, mime: "audio/ogg", plays: true },
  { file: "04.m4a", title: "Aac Four", codec: "m4a", lossless: false, mime: "audio/mp4", plays: true },
] as const;

function makeFormats(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const source = (frequency: number) => ["-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=4`];
  const meta = (title: string) => [
    "-metadata",
    `title=${title}`,
    "-metadata",
    "artist=Format Artist",
    "-metadata",
    "album=Format Album",
    "-metadata",
    "track=1",
  ];
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...source(260), "-c:a", "flac", ...meta(CODECS[0].title), join(dir, CODECS[0].file)]);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...source(300), "-c:a", "libmp3lame", "-q:a", "6", ...meta(CODECS[1].title), join(dir, CODECS[1].file)]);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...source(340), "-c:a", "libvorbis", "-q:a", "5", ...meta(CODECS[2].title), join(dir, CODECS[2].file)]);
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...source(380), "-c:a", "aac", "-b:a", "160k", ...meta(CODECS[3].title), join(dir, CODECS[3].file)]);
}

test("FLAC, MP3, OGG and M4A index with the right codec, MIME and playback", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-formats-"));
  const musicDir = join(root, "music");
  makeFormats(musicDir);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    const scanned = await run.page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) return { ok: false as const, error: added.error };
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
          return { ok: true as const, summary: status.value.lastSummary };
        }
      }
      return { ok: false as const, error: "scan timeout" };
    }, musicDir);
    expect(scanned.ok, JSON.stringify(scanned)).toBe(true);

    const tracks = await run.page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const page = await bridge.library.queryTracks({
        offset: 0,
        limit: 20,
        sort: { field: "title", dir: "asc" },
      });
      return page.ok ? page.value.items : [];
    });
    expect(tracks, "indexed tracks").toHaveLength(CODECS.length);

    const byCodec = new Map(tracks.map((track) => [track.title, track]));
    for (const expected of CODECS) {
      const track = byCodec.get(expected.title);
      expect(track, `indexed ${expected.file}`).toBeDefined();
      expect(track?.codec).toBe(expected.codec);
      expect(track?.isLossless).toBe(expected.lossless);
      expect(track?.durationMs).toBeGreaterThan(2_000);
    }

    // The protocol serves each file with its own type and honours ranges.
    const served = await run.page.evaluate(async (titles: string[]) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const page = await bridge.library.queryTracks({ offset: 0, limit: 20 });
      if (!page.ok) return [];
      const audio = page.value.items.filter((track) => titles.includes(track.title));
      const results: Array<{ title: string; status: number; type: string; ranges: boolean }> = [];
      for (const track of audio as Track[]) {
        const response = await fetch(`zylph-media://track/${track.id}`);
        results.push({
          title: track.title,
          status: response.status,
          type: response.headers.get("content-type") ?? "",
          ranges: response.headers.get("accept-ranges") === "bytes",
        });
        // Range request: the first 2 bytes must come back as 206.
        const ranged = await fetch(`zylph-media://track/${track.id}`, {
          headers: { Range: "bytes=0-1" },
        });
        results[results.length - 1] = { ...results[results.length - 1]!, status: ranged.status };
      }
      return results;
    }, CODECS.map((codec) => codec.title) as unknown as string[]);

    for (const expected of CODECS) {
      const result = served.find((entry) => entry.title === expected.title);
      expect(result, `served ${expected.file}`).toBeDefined();
      expect(result?.status, `${expected.file} range status`).toBe(206);
      expect(result?.type, `${expected.file} content type`).toBe(expected.mime);
      expect(result?.ranges, `${expected.file} accepts ranges`).toBe(true);
    }

    // Losslessness is surfaced in the table as the badge, and the decoded formats play.
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await expect(run.page.locator(".rows-inner .row .badge-hi").first()).toHaveText("16/44");
    await run.page.screenshot({ path: join(SCREENS_DIR, "formats.png") });

    // Every advertised format must actually decode and advance. Position is the evidence:
    // it is published by the engine's own clock, whereas the transport label can lag a tick
    // under a device-less audio stack.
    for (const expected of CODECS) {
      const row = run.page.locator(".rows-inner .row", { hasText: expected.title });
      await row.click();
      await expect(run.page.locator(".player .np-title")).toHaveText(expected.title, {
        timeout: 20_000,
      });
      const before = await run.page.locator(".player .time.now").innerText();
      await expect
        .poll(() => run.page.locator(".player .time.now").innerText(), {
          timeout: 8_000,
          intervals: [250, 250, 500, 500, 1_000],
        })
        .not.toBe(before);
      const error = await run.page.locator(".np-error").count();
      expect(error, `${expected.title} reported no playback error`).toBe(0);
    }

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
