import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * A track that cannot be decoded must say so. The engine already fails the load, records the
 * error and (when there is a next track) auto-skips; without a surface in the player bar the
 * user only saw a track that "paused by itself", which is the worst possible failure mode in
 * a music player.
 */

function makeTrack(dir: string, title: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${title}.mp3`);
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=4",
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", `title=${title}`,
    "-metadata", "artist=Corrupt Test",
    "-metadata", "album=Unreadable",
    file,
  ]);
  return file;
}

test("an unreadable track is reported instead of looking paused", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-errors-"));
  const musicDir = join(root, "music");
  const file = makeTrack(musicDir, "Broken Track");
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const scan = await run.page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) return { ok: false as const, error: added.error };
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
          return { ok: true as const };
        }
      }
      return { ok: false as const, error: "scan timeout" };
    }, musicDir);
    expect(scan.ok, JSON.stringify(scan)).toBe(true);
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // Destroy the audio bytes after indexing: the database still knows the track, decoding fails.
    writeFileSync(file, "not an mp3 at all, just bytes");

    await run.page.locator(".rows-inner .row").first().click();
    const errorLine = run.page.locator(".player .np-error");
    await expect(errorLine).toBeVisible({ timeout: 20_000 });
    await expect(errorLine).toContainText("Couldn’t play this track");
    await expect(run.page.locator(".player .np-title")).toHaveText("Broken Track");
    await run.page.screenshot({ path: join(SCREENS_DIR, "playback-error.png") });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
