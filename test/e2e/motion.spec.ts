import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Motion contract: the playing-row equalizer is the only looping
 * animation and it pauses with playback; `prefers-reduced-motion` zeroes motion, turns the
 * equalizer into a dot and freezes the visualiser into a static histogram.
 */

function makeTrack(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=30",
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", "title=Motion Track",
    "-metadata", "artist=Motion Artist",
    "-metadata", "album=Motion Album",
    join(dir, "motion.mp3"),
  ]);
}

test("the equalizer loops while playing, pauses with playback, and honours reduced motion", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-motion-"));
  const musicDir = join(root, "music");
  makeTrack(musicDir);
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

    await run.page.locator(".rows-inner .row").first().click();
    await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause", {
      timeout: 15_000,
    });

    const animation = (selector: string) =>
      run.page.locator(selector).first().evaluate((element) => {
        const style = getComputedStyle(element);
        return { name: style.animationName, state: style.animationPlayState };
      });

    // Playing: the row equalizer is live.
    await expect
      .poll(async () => (await animation(".row.is-playing .eq i")).name, { timeout: 10_000 })
      .toBe("eq-bounce");
    expect((await animation(".row.is-playing .eq i")).state).toBe("running");

    // Paused: the same bars stop animating.
    await run.page.locator(".player .tbtn-main").click();
    await expect
      .poll(async () => (await animation(".row.is-playing .eq i")).name, { timeout: 10_000 })
      .toBe("none");

    // Reduced motion: equalizer becomes a static dot and no loop runs.
    await run.page.emulateMedia({ reducedMotion: "reduce" });
    await run.page.locator(".player .tbtn-main").click();
    await expect
      .poll(async () => (await animation(".row.is-playing .eq i")).name, { timeout: 10_000 })
      .toBe("none");
    const dotOnly = await run.page
      .locator(".row.is-playing .eq i")
      .evaluateAll((bars) => bars.map((bar) => getComputedStyle(bar).display));
    expect(dotOnly.filter((display) => display !== "none")).toHaveLength(1);

    // Visualiser freezes: two samples a moment apart must be identical.
    await run.page.getByRole("button", { name: "Open now playing" }).click();
    await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
    const heights = () =>
      run.page.locator(".np-spectrum i").evaluateAll((bars) =>
        bars.map((bar) => (bar as HTMLElement).style.height),
      );
    await run.page.waitForTimeout(300);
    const firstSample = await heights();
    await run.page.waitForTimeout(400);
    const secondSample = await heights();
    expect(secondSample).toEqual(firstSample);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
