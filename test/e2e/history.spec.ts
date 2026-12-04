import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * Play history end to end: finishing a track writes a play,
 * moves the aggregate counters, and the Recently played screen reads it back from the index.
 * Before this existed, `last_played_at` and `play_count` were inert columns and "Last played"
 * was a sort that sorted nothing.
 */

function makeFixture(dir: string, trackCount: number): void {
  mkdirSync(dir, { recursive: true });
  for (let index = 1; index <= trackCount; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${260 + index * 40}:duration=2`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=History ${index}`,
      "-metadata", "artist=History Artist",
      "-metadata", "album=History Album",
      "-metadata", `track=${index}`,
      join(dir, `h-${index}.mp3`),
    ]);
  }
}

test("finishing a track records a play and Recently played reads it back", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-history-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir, 3);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const scan = await run.page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) return { ok: false as const, error: added.error };
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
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

    // Nothing has been played yet, so Recently played is empty.
    await run.page.getByRole("button", { name: /^Recently played/ }).click();
    await run.page.waitForSelector(".stage-empty .es-title", { timeout: 15_000 });
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("Nothing played yet");

    // Play the first track and let it finish; the engine auto-advances when it ends.
    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row", { timeout: 15_000 });
    await run.page.locator(".rows-inner .row").first().click();
    await expect(run.page.locator(".player .np-title")).toHaveText("History 1", { timeout: 15_000 });

    // Playback must actually be running before the end-of-track path can fire; a suspended
    // audio context in this device-less container is an environment failure, not app logic.
    await run.page.waitForFunction(
      () => (document.querySelector(".player .time.now")?.textContent ?? "0:00") !== "0:00",
      undefined,
      { timeout: 20_000 },
    );
    await expect(run.page.locator(".player .np-title")).toHaveText("History 2", { timeout: 25_000 });

    // The play is recorded asynchronously; wait for the IPC truth before asserting the screen.
    const recorded = await run.page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const recent = await bridge.history.listRecent({ limit: 10 });
        if (recent.ok && recent.value.length > 0) {
          const most = await bridge.history.listMostPlayed({ limit: 10 });
          return {
            recent: recent.value.map((track) => track.title),
            mostPlayed: most.ok ? most.value.map((track) => `${track.title}:${track.playCount}`) : [],
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return { recent: [] as string[], mostPlayed: [] as string[] };
    });
    expect(recorded.recent[0], `recent list ${JSON.stringify(recorded)}`).toBe("History 1");
    expect(recorded.mostPlayed[0], "most played counters").toBe("History 1:1");

    await run.page.getByRole("button", { name: /^Recently played/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 15_000 });
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("History 1");
    await run.page.screenshot({ path: join(SCREENS_DIR, "recently-played.png") });

    // Most played is the same history read through the play counters.
    await run.page.getByRole("button", { name: "Most played" }).click();
    await run.page.waitForSelector(".table-plays .row .t-title", { timeout: 15_000 });
    await expect(run.page.locator(".table-plays .row .t-title").first()).toHaveText("History 1");
    await expect(run.page.locator(".table-plays .row .cell-plays").first()).toHaveText("1");
    await run.page.screenshot({ path: join(SCREENS_DIR, "most-played.png") });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
