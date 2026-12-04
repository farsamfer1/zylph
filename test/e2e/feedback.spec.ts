import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * The first human round of feedback, pinned as tests:
 *  - filter chips can never dead-end the page (toolbar stays, "Show all" escapes),
 *  - shuffle/repeat are visible and changeable before anything plays,
 *  - repeat-one actually loops when the deck ends,
 *  - seek/volume can be dragged and wheel-nudged, not just clicked.
 */

function makeTracks(dir: string, count: number, seconds: number): void {
  mkdirSync(dir, { recursive: true });
  for (let index = 1; index <= count; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${200 + index * 40}:duration=${seconds}`,
      "-c:a", "libmp3lame", "-q:a", "6", "-id3v2_version", "3",
      "-metadata", `title=Feedback Track ${index}`,
      "-metadata", "artist=Feedback Artist",
      "-metadata", "album=Feedback Album",
      "-metadata", `track=${index}`,
      join(dir, `f-${index}.mp3`),
    ]);
  }
}

async function scanFolder(page: Page, dir: string): Promise<void> {
  const result = await page.evaluate(async (target: string) => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const added = await bridge.roots.add({ path: target });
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
  }, dir);
  expect(result.ok, JSON.stringify(result)).toBe(true);
}

test("filter chips keep the toolbar and offer a way back", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-feedback-filters-"));
  makeTracks(join(root, "music"), 3, 3);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await scanFolder(run.page, join(root, "music"));
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // MP3 fixtures: there is nothing lossless and nothing missing.
    await run.page.getByRole("button", { name: "Lossless" }).click();
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("No lossless tracks", {
      timeout: 10_000,
    });
    // The chip row must still be there, and "Show all" must restore the list.
    await expect(run.page.getByRole("button", { name: "All", exact: true })).toBeVisible();
    await run.page.getByRole("button", { name: "Show all tracks" }).click();
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText(
      "Feedback Track 1",
      { timeout: 10_000 },
    );

    await run.page.getByRole("button", { name: "Missing" }).click();
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("Nothing is missing", {
      timeout: 10_000,
    });
    await run.page.getByRole("button", { name: "Show all tracks" }).click();
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText(
      "Feedback Track 1",
      { timeout: 10_000 },
    );

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("shuffle and repeat are changeable before anything plays, and repeat-one loops", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-feedback-loop-"));
  makeTracks(join(root, "music"), 2, 4);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    // Before any playback: both toggles must respond in the UI.
    const repeat = run.page.getByRole("button", { name: /^Repeat/ });
    await expect(repeat).toHaveAttribute("aria-label", "Repeat off");
    await repeat.click();
    await expect(repeat).toHaveAttribute("aria-label", "Repeat all", { timeout: 5_000 });
    await repeat.click();
    await expect(repeat).toHaveAttribute("aria-label", "Repeat one", { timeout: 5_000 });

    const shuffle = run.page.getByRole("button", { name: "Shuffle" });
    await expect(shuffle).toHaveAttribute("aria-pressed", "false");
    await shuffle.click();
    await expect(shuffle).toHaveAttribute("aria-pressed", "true", { timeout: 5_000 });
    await shuffle.click();
    await expect(shuffle).toHaveAttribute("aria-pressed", "false", { timeout: 5_000 });

    // Repeat one: a 2 s track must come back around by itself.
    await scanFolder(run.page, join(root, "music"));
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await run.page.locator(".rows-inner .row").first().click();
    await expect(run.page.locator(".player .np-title")).toHaveText("Feedback Track 1", {
      timeout: 15_000,
    });
    // Let the track end and replay at least once, then prove the clock is really moving again:
    // a silently-ended deck used to keep the "Pause" label while position sat at the end.
    await run.page.waitForTimeout(5_500);
    await expect(run.page.locator(".player .np-title")).toHaveText("Feedback Track 1");
    await expect(run.page.locator(".player .tbtn-main"), "still looping").toHaveAttribute(
      "aria-label",
      "Pause",
      { timeout: 8_000 },
    );
    const positionNow = await run.page.locator(".player .time.now").innerText();
    await expect
      .poll(() => run.page.locator(".player .time.now").innerText(), {
        timeout: 6_000,
        intervals: [300, 300, 600],
      })
      .not.toBe(positionNow);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("volume and seek respond to dragging and the wheel", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-feedback-sliders-"));
  makeTracks(join(root, "music"), 1, 30);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await scanFolder(run.page, join(root, "music"));
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await run.page.locator(".rows-inner .row").first().click();
    await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause", {
      timeout: 15_000,
    });

    const volume = run.page.locator('.player [role="slider"][aria-label="Volume"]');
    const volumeBox = await volume.boundingBox();
    expect(volumeBox, "volume rail box").not.toBeNull();
    const { x, y, width, height } = volumeBox as { x: number; y: number; width: number; height: number };
    const rowY = y + height / 2;

    // Drag from 70% down to 30%: the readout must follow continuously, not just on click.
    await run.page.mouse.move(x + width * 0.7, rowY);
    await run.page.mouse.down();
    await run.page.mouse.move(x + width * 0.5, rowY, { steps: 4 });
    await run.page.mouse.move(x + width * 0.3, rowY, { steps: 4 });
    await run.page.mouse.up();
    const draggedValue = Number(await volume.getAttribute("aria-valuenow"));
    expect(draggedValue, "volume after drag").toBeGreaterThan(20);
    expect(draggedValue, "volume after drag").toBeLessThan(40);

    // Wheel nudges it up without scrolling the page.
    const beforeWheel = Number(await volume.getAttribute("aria-valuenow"));
    await run.page.mouse.move(x + width * 0.3, rowY);
    await run.page.mouse.wheel(0, -120);
    await expect
      .poll(async () => Number(await volume.getAttribute("aria-valuenow")), { timeout: 5_000 })
      .toBeGreaterThan(beforeWheel);

    // Seek drag: jump to roughly the middle and keep playing.
    const seek = run.page.locator('.player [role="slider"][aria-label="Seek"]');
    const seekBox = await seek.boundingBox();
    const seekY = (seekBox?.y ?? 0) + (seekBox?.height ?? 0) / 2;
    await run.page.mouse.move((seekBox?.x ?? 0) + (seekBox?.width ?? 0) * 0.5, seekY);
    await run.page.mouse.down();
    await run.page.mouse.move((seekBox?.x ?? 0) + (seekBox?.width ?? 0) * 0.6, seekY, { steps: 4 });
    await run.page.mouse.up();
    await expect
      .poll(async () => Number(await seek.getAttribute("aria-valuenow")), { timeout: 5_000 })
      .toBeGreaterThan(10);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
