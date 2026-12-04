import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { launchZylph } from "./helpers";

/**
 * Round 8 bug fixes, each pinned to the symptom that was reported:
 *
 *  1. `M` muted the engine but nothing in the player bar moved: the control read `volume`
 *     only, so the speaker, the rail and the ARIA text all stayed "audible".
 *  2. In the two light themes the accent swatches changed `data-accent` and nothing else:
 *     the light-theme token blocks are declared after the accent blocks and outranked them.
 *  3. The progress bar jumped on resume (a pause was credited as playback) and on a track
 *     change (the outgoing deck's position was published against the new duration).
 */

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const encode = (file: string, title: string, seconds: number): void => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Round Eight",
      "-metadata", "album=Round Eight",
      "-metadata", "track=1",
      file,
    ]);
  };
  encode(join(dir, "01-long.mp3"), "Long One", 40);
  encode(join(dir, "02-long.mp3"), "Long Two", 40);
  encode(join(dir, "03-short.mp3"), "Short", 6);
}

async function importLibrary(page: Page, dir: string): Promise<void> {
  await page.evaluate(
    async ({ path }: { path: string }) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      await bridge.roots.add({ path });
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
      }
      throw new Error("scan did not finish");
    },
    { path: dir },
  );
  await page.locator(".rail .nav-item", { hasText: "Tracks" }).click();
  await page.waitForSelector(".rows-inner .row", { timeout: 20_000 });
}

/** Collect the progress fill's width (percent of the track) on every frame for `ms`. */
async function sampleFill(page: Page, ms: number): Promise<number[]> {
  return page.evaluate(async (duration: number) => {
    const values: number[] = [];
    const start = performance.now();
    return await new Promise<number[]>((resolve) => {
      const tick = (): void => {
        const fill = document.querySelector(".player .seek-fill") as HTMLElement | null;
        values.push(Number.parseFloat(fill?.style.width ?? "0"));
        if (performance.now() - start < duration) requestAnimationFrame(tick);
        else resolve(values);
      };
      requestAnimationFrame(tick);
    });
  }, ms);
}

const fillWidth = async (page: Page): Promise<number> =>
  Number.parseFloat((await page.locator(".player .seek-fill").evaluate((el) => (el as HTMLElement).style.width)) || "0");

interface VolumeFacts {
  label: string | null;
  tip: string | null;
  pressed: string | null;
  icon: string | null;
  fill: number;
  now: string | null;
  text: string | null;
  className: string | null;
}

async function volumeFacts(page: Page): Promise<VolumeFacts> {
  return page.evaluate(() => {
    const button = document.querySelector(".player .vol .icon-btn");
    const fill = document.querySelector(".player .vol-fill") as HTMLElement | null;
    const rail = document.querySelector(".player .vol-rail");
    return {
      label: button?.getAttribute("aria-label") ?? null,
      tip: button?.getAttribute("data-tip") ?? null,
      pressed: button?.getAttribute("aria-pressed") ?? null,
      icon: button?.querySelector("use")?.getAttribute("href") ?? null,
      fill: Number.parseFloat(fill?.style.width ?? "0"),
      now: rail?.getAttribute("aria-valuenow") ?? null,
      text: rail?.getAttribute("aria-valuetext") ?? null,
      className: (document.querySelector(".player .vol") as HTMLElement | null)?.className ?? null,
    };
  });
}

test("M shows up in the volume control, and adjusting volume leaves mute", async () => {
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await expect.poll(async () => (await volumeFacts(page)).label).toBe("Mute");
    const audible = await volumeFacts(page);
    expect(audible.icon).toBe("#i-volume");
    expect(audible.pressed).toBe("false");

    await page.keyboard.press("m");
    await expect.poll(async () => (await volumeFacts(page)).label).toBe("Unmute");
    const muted = await volumeFacts(page);
    expect(muted).toMatchObject({
      tip: "Unmute (M)",
      pressed: "true",
      icon: "#i-mute",
      fill: 0,
      now: "0",
      text: "Muted",
      className: "vol is-muted",
    });

    // Volume keys are a way out of mute: the level must be audible again.
    await page.keyboard.press("ArrowUp");
    await expect.poll(async () => (await volumeFacts(page)).label).toBe("Mute");
    const restored = await volumeFacts(page);
    expect(restored.pressed).toBe("false");
    expect(restored.fill).toBeGreaterThan(0);
    expect(restored.text).not.toBe("Muted");
  } finally {
    await run.close();
  }
});

test("accent changes repaint the light themes", async () => {
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.keyboard.press("Control+,");
    await page.waitForSelector(".prefs", { timeout: 15_000 });

    const accentPaint = async (): Promise<string> =>
      page.locator(".player .seek-fill").evaluate((el) => getComputedStyle(el).backgroundColor);
    const accentAttr = async (): Promise<string | null> =>
      page.locator("html").evaluate((el) => (el as HTMLElement).dataset.accent ?? null);

    await page.locator(".pref-choice", { hasText: "Paper" }).click();
    await expect.poll(accentPaint).toBe("rgb(181, 116, 58)");
    expect(await accentAttr()).toBe("amber");

    await page.locator(".swatch", { hasText: "Sky" }).click();
    await expect.poll(accentAttr).toBe("sky");
    await expect.poll(accentPaint).toBe("rgb(112, 135, 154)");

    await page.locator(".swatch", { hasText: "Clay" }).click();
    await expect.poll(accentPaint).toBe("rgb(173, 116, 86)");

    await page.locator(".swatch", { hasText: "Sage" }).click();
    await expect.poll(accentPaint).toBe("rgb(121, 138, 109)");

    await page.locator(".pref-choice", { hasText: "Porcelain" }).click();
    await expect.poll(accentAttr).toBe("sage");
    await expect.poll(accentPaint).toBe("rgb(111, 128, 100)");

    await page.locator(".swatch", { hasText: "Rose" }).click();
    await expect.poll(accentPaint).toBe("rgb(149, 108, 124)");

    // The wash has to follow the accent too, or selection tints stay amber.
    const line = await page.locator("html").evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--amber-line").trim(),
    );
    expect(line.toLowerCase()).toContain("#956c7c");
  } finally {
    await run.close();
  }
});

test("the progress bar does not jump on resume or track change", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-r8-"));
  const musicDir = join(root, "music");
  makeLibrary(musicDir);
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await importLibrary(page, musicDir);

    await page.locator(".rows-inner .row").first().click();
    await page.waitForSelector('.player [aria-label="Pause"]', { timeout: 20_000 });
    await page.waitForTimeout(1_500);

    // Resume after a pause: the bar may advance by the sampled second, never by the pause.
    await page.locator('.player [aria-label="Pause"]').click();
    await page.waitForTimeout(200);
    const pausedAt = await fillWidth(page);
    expect(pausedAt).toBeGreaterThan(1);
    await page.waitForTimeout(2_500);
    await page.locator('.player [aria-label="Play"]').click();
    const resumed = await sampleFill(page, 1_000);
    const resumeMax = Math.max(...resumed);
    expect(resumeMax).toBeLessThan(pausedAt + 4); // ~1.6 s on a 40 s track; the pause leap was 7.7
    const resumeMin = Math.min(...resumed.slice(1));
    expect(resumeMin).toBeGreaterThan(pausedAt - 3); // no snap-back either

    // Track change: the new track starts at zero, never at the outgoing deck's position.
    await page.locator(".rows-inner .row").nth(2).click();
    const switched = await sampleFill(page, 500);
    expect(Math.max(...switched)).toBeLessThan(15); // 0.9 s on a 6 s track; the leak was 42 %

    // Same guarantee for the Next button on a long track.
    await page.locator(".rows-inner .row").first().click();
    await page.waitForTimeout(1_500);
    await page.locator('.player [aria-label="Next"]').click();
    const advanced = await sampleFill(page, 500);
    expect(Math.max(...advanced)).toBeLessThan(15);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
