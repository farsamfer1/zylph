import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Overflow titles: a long track name glides right-to-left in its slot, pauses, and comes back.
 * Short titles stay perfectly still (no animation class at all). List rows only run the marquee
 * while hovered/focused or when they are the playing row.
 */

const LONG =
  "A Very Long Track Title That Absolutely Will Not Fit Inside The Player Bar Placeholder At All";
const SHORT = "Kite";

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const encode = (file: string, title: string, track: number): void => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${240 + track * 40}:duration=20`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Marquee Artist",
      "-metadata", "album=Marquee Album",
      "-metadata", `track=${track}`,
      file,
    ]);
  };
  encode(join(dir, "01-long.mp3"), LONG, 1);
  encode(join(dir, "02-short.mp3"), SHORT, 2);
}

test("overflowing titles marquee, short titles stay still", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-marquee-"));
  const musicDir = join(root, "music");
  makeLibrary(musicDir);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await run.page.evaluate(
      async ({ dir }: { dir: string }) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        await bridge.roots.add({ path: dir });
        await bridge.scan.start({ full: true });
        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
        }
        throw new Error("scan did not finish");
      },
      { dir: musicDir },
    );
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // The long row title overflows its cell and is set up to animate.
    const longRow = run.page.locator(".rows-inner .row", { hasText: LONG });
    const longTitle = longRow.locator(".marquee.t-title");
    await expect(longTitle).toHaveClass(/is-overflowing/);
    const shortTitle = run.page
      .locator(".rows-inner .row", { hasText: SHORT })
      .locator(".marquee.t-title");
    await expect(shortTitle).not.toHaveClass(/is-overflowing/);

    // Row marquees wait for the pointer (or playback) before moving.
    const pausedState = await longTitle.evaluate(
      (element) => getComputedStyle(element.querySelector(".marquee-text") as Element).animationPlayState,
    );
    expect(pausedState).toBe("paused");
    await longRow.hover();
    await expect
      .poll(() =>
        longTitle.evaluate(
          (element) => getComputedStyle(element.querySelector(".marquee-text") as Element).animationPlayState,
        ),
      )
      .toBe("running");

    // The player bar shows the playing title and scrolls it continuously.
    await longRow.click();
    await expect(run.page.locator(".player .np-title")).toHaveText(LONG, { timeout: 10_000 });
    const bar = run.page.locator(".player .np-title");
    await expect(bar).toHaveClass(/is-overflowing/);
    const animation = await bar.evaluate((element) => {
      const text = element.querySelector(".marquee-text") as Element;
      return {
        name: getComputedStyle(text).animationName,
        playState: getComputedStyle(text).animationPlayState,
        distance: getComputedStyle(element).getPropertyValue("--mq-distance").trim(),
        transform: getComputedStyle(text).transform,
      };
    });
    expect(animation.name).toBe("marquee-glide");
    expect(animation.playState).toBe("running");
    expect(animation.distance).toMatch(/^\d+px$/);
    await expect
      .poll(
        () =>
          bar.evaluate(
            (element) =>
              getComputedStyle(element.querySelector(".marquee-text") as Element).transform,
          ),
        { timeout: 4_000, intervals: [120, 200, 300] },
      )
      .not.toBe(animation.transform);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
