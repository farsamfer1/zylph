import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { buildTrayMenuTemplate, type TrayMenuActions } from "../../src/main/windows/tray";
import { BRIDGE_LOG, expectHealthy, launchZylph, waitForLog } from "./helpers";

/**
 * Desktop shell proof: the tray menu's state logic and the OS media integration (MPRIS via
 * MediaSession). The tray itself cannot be asserted headlessly (xvfb has no status-notifier
 * host), so the menu is tested as the pure function it is — that is the actual state logic;
 * `new Tray()` only mounts it.
 */

const ARTIST = "Nils Frahm";
const ALBUM = "All Melody";


/** Deterministic tagged MP3s with embedded cover art, via ffmpeg (same recipe as library.spec). */
function makeFixtureLibrary(dir: string, trackCount: number): void {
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
      "-f", "lavfi", "-i", `sine=frequency=${180 + index * 25}:duration=8`,
      "-i", cover,
      "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-id3v2_version", "3",
      "-metadata", `title=Track ${String(index).padStart(2, "0")}`,
      "-metadata", `artist=${ARTIST}`,
      "-metadata", `album=${ALBUM}`,
      "-metadata", `track=${index}`,
      "-metadata", "date=2019",
      "-metadata:s:v", "title=Album cover",
      "-metadata:s:v", "comment=Cover (front)",
      join(dir, `track-${String(index).padStart(2, "0")}.mp3`),
    ]);
  }
}

async function indexFolder(page: Page, rootPath: string): Promise<void> {
  const result = await page.evaluate(async (dir: string) => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const added = await bridge.roots.add({ path: dir });
    if (!added.ok) return { ok: false as const, error: `roots.add: ${added.error}` };
    const started = await bridge.scan.start({ full: true });
    if (!started.ok) return { ok: false as const, error: `scan.start: ${started.error}` };
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const status = await bridge.scan.getStatus();
      if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
        return { ok: true as const, indexed: status.value.lastSummary.tracksAdded };
      }
    }
    return { ok: false as const, error: "scan did not finish within 40 s" };
  }, rootPath);
  if (!result.ok) throw new Error(result.error);
}

test.describe("desktop shell", () => {
  test("tray menu follows playback state (pure template, no tray host needed)", () => {
    let toggles = 0;
    let quits = 0;
    const actions: TrayMenuActions = {
      togglePlayback: () => {
        toggles += 1;
      },
      next: () => {},
      previous: () => {},
      showMainWindow: () => {},
      quit: () => {
        quits += 1;
      },
    };

    const playing = buildTrayMenuTemplate("playing", actions);
    expect(playing.map((item) => item.label ?? item.type)).toEqual([
      "Pause",
      "Next",
      "Previous",
      "separator",
      "Show Zylph",
      "Quit",
    ]);
    expect(buildTrayMenuTemplate("paused", actions)[0]?.label).toBe("Play");
    expect(buildTrayMenuTemplate("idle", actions)[0]?.label).toBe("Play");
    // Before the first snapshot the tray still offers a working Play item.
    expect(buildTrayMenuTemplate(null, actions)[0]?.label).toBe("Play");

    playing[0]?.click?.();
    playing[5]?.click?.();
    expect(toggles).toBe(1);
    expect(quits).toBe(1);
  });

  test("OS media session mirrors the engine and upgrades artwork to a data URL", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-media-"));
    const musicDir = join(fixtureRoot, "music");
    makeFixtureLibrary(musicDir, 3);

    const run = await launchZylph();
    try {
      await waitForLog(run, BRIDGE_LOG);
      await indexFolder(run.page, musicDir);
      await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

      await run.page.locator(".rows-inner .row").first().click();
      await expect(run.page.locator(".player .np-title")).toHaveText("Track 01", {
        timeout: 15_000,
      });
      await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause");

      // MediaSession is the MPRIS path on Linux.
      await expect
        .poll(() => run.page.evaluate(() => navigator.mediaSession.metadata?.title ?? null))
        .toBe("Track 01");
      expect(await run.page.evaluate(() => navigator.mediaSession.playbackState)).toBe("playing");

      // OS media controls cannot fetch `zylph-media://`; the artwork is upgraded to a data URL.
      await expect
        .poll(
          () => run.page.evaluate(() => navigator.mediaSession.metadata?.artwork?.[0]?.src ?? ""),
          { timeout: 15_000, intervals: [200, 400, 800] },
        )
        .toMatch(/^data:image\//);

      expectHealthy(run);
    } finally {
      await run.close();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
