import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * M6 acceptance: relaunching restores the last view, scroll position,
 * queue, the playing track paused at its position, and playback settings.
 *
 * Two real launches against one isolated profile — this is the only way to prove persistence
 * rather than an in-memory illusion.
 */

const ALBUM = "Restore Album";

function makeFixture(dir: string, trackCount: number): void {
  mkdirSync(dir, { recursive: true });
  const cover = join(dir, "cover.jpg");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "gradients=s=320x320:c0=0xE3A45C:c1=0x2B2B33:x0=40:y0=40:x1=300:y1=300",
    "-frames:v", "1", cover,
  ]);
  for (let index = 1; index <= trackCount; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${200 + index * 30}:duration=30`,
      "-i", cover,
      "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-id3v2_version", "3",
      "-metadata", `title=Track ${String(index).padStart(2, "0")}`,
      "-metadata", "artist=Restore Artist",
      "-metadata", `album=${ALBUM}`,
      "-metadata", `track=${index}`,
      join(dir, `t-${String(index).padStart(2, "0")}.mp3`),
    ]);
  }
}

async function scanFolder(page: import("@playwright/test").Page, dir: string): Promise<void> {
  const scan = await page.evaluate(async (musicDir: string) => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const added = await bridge.roots.add({ path: musicDir });
    if (!added.ok) return { ok: false as const, error: added.error };
    const started = await bridge.scan.start({ full: true });
    if (!started.ok) return { ok: false as const, error: started.error };
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const status = await bridge.scan.getStatus();
      if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
        return { ok: true as const };
      }
    }
    return { ok: false as const, error: "scan did not finish" };
  }, dir);
  expect(scan.ok, JSON.stringify(scan)).toBe(true);
}

const secondsOf = (text: string): number => {
  const [minutes, seconds] = text.split(":").map((part) => Number(part));
  return (minutes ?? 0) * 60 + (seconds ?? 0);
};

test("relaunch restores view, scroll, queue, paused position and settings", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-session-home-"));
  const musicDir = join(mkdtempSync(join(tmpdir(), "zylph-session-music-")), "music");
  // Enough rows that the table actually overflows and can hold a scroll offset.
  makeFixture(musicDir, 25);

  let savedVolume = "";
  let savedPosition = 0;

  const first = await launchZylph({ sandboxHome });
  try {
    await first.page.waitForSelector(".win", { timeout: 20_000 });
    await scanFolder(first.page, musicDir);
    await first.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // Scroll the library so there is something to restore.
    await first.page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(".rows-scroll");
      if (scroller) {
        scroller.scrollTop = 44;
        scroller.dispatchEvent(new Event("scroll"));
      }
    });

    const appliedScroll = await first.page
      .locator(".rows-scroll")
      .evaluate((element) => (element as HTMLElement).scrollTop);
    expect(appliedScroll, "first run scroll applied").toBeGreaterThan(30);

    // Play, let the position advance, then lower the volume from the keyboard.
    await first.page.locator(".rows-inner .row").first().click();
    await expect(first.page.locator(".player .np-title")).toHaveText("Track 01", { timeout: 15_000 });
    await first.page.waitForTimeout(1_600);
    await first.page.locator(".rail .nav-item").first().click();
    await first.page.keyboard.press("ArrowDown");
    await first.page.keyboard.press("ArrowDown");

    savedVolume = await first.page
      .locator(".player .vol-fill")
      .evaluate((element) => (element as HTMLElement).style.width);
    savedPosition = secondsOf(await first.page.locator(".player .time.now").innerText());
    expect(savedVolume, "volume should have moved off 80%").not.toBe("80%");
    expect(savedPosition, "playback should have advanced").toBeGreaterThan(0);

    // Leave the app on the album shelf; this is the view that must come back.
    await first.page.getByRole("button", { name: /^Albums/ }).click();
    await first.page.waitForSelector(".album-grid .album-card", { timeout: 15_000 });
    // Resize the window: geometry is part of the session and must come back too.
    await first.app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 60, y: 50, width: 1120, height: 720 });
    });

    // Give the throttled session write a beat to land before the window closes. Re-read the
    // position here: the session records what playback reached, not what it was earlier.
    await first.page.waitForTimeout(1_200);
    savedPosition = secondsOf(await first.page.locator(".player .time.now").innerText());


  } finally {
    await first.close();
  }

  const second = await launchZylph({ sandboxHome });
  try {
    // Window geometry restored.
    const bounds = await second.app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.getBounds(),
    );
    expect(bounds?.width, "restored window width").toBe(1120);
    expect(bounds?.height, "restored window height").toBe(720);

    // 1. Last view restored.
    await second.page.waitForSelector(".album-grid .album-card", { timeout: 20_000 });
    await expect(second.page.locator(".rail .nav-item[aria-current='page']")).toContainText("Albums");

    // 2. Queue + track restored, paused at the saved position.
    const rowTitle = second.page.locator(".player .np-title");
    await expect(rowTitle).toHaveText("Track 01", { timeout: 15_000 });
    await expect(second.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Play");
    const restoredPosition = secondsOf(await second.page.locator(".player .time.now").innerText());
    expect(restoredPosition, "restored position should be near the saved one").toBeGreaterThan(0);
    expect(restoredPosition).toBeLessThanOrEqual(savedPosition + 1);

    // 3. Settings restored.
    const restoredVolume = await second.page
      .locator(".player .vol-fill")
      .evaluate((element) => (element as HTMLElement).style.width);
    expect(restoredVolume).toBe(savedVolume);

    // 4. Scroll position restored when the library view is reopened.
    await second.page.getByRole("button", { name: /^All tracks/ }).click();
    await second.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    // Restoring scroll waits for the virtualised list to reach its full height, so poll
    // instead of sampling the instant the first row appears.
    await expect
      .poll(
        () =>
          second.page
            .locator(".rows-scroll")
            .evaluate((element) => (element as HTMLElement).scrollTop),
        { timeout: 10_000, intervals: [100, 200, 400] },
      )
      .toBeGreaterThan(30);

    // 5. Queue has the upcoming tracks again.
    await second.page.getByRole("button", { name: "Open now playing" }).click();
    await second.page.waitForSelector(".np-overlay", { timeout: 15_000 });
    await second.page.getByRole("button", { name: "Queue", exact: true }).click();
    const upcoming = await second.page.locator(".np-queue-row").count();
    expect(upcoming, "restored queue entries").toBeGreaterThan(0);

    expectHealthy(second);
  } finally {
    await second.close();
    rmSync(sandboxHome, { recursive: true, force: true });
    rmSync(join(musicDir, ".."), { recursive: true, force: true });
  }
});
