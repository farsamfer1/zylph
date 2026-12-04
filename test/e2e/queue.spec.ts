import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import {
  BRIDGE_LOG,
  SCREENS_DIR,
  WINDOW,
  capture,
  expectHealthy,
  expectScreenshotMatchesViewport,
  launchZylph,
  settle,
  setWindowContentSize,
  viewMetrics,
  waitForLog,
} from "./helpers";

/**
 * M4/M5 UI contract proof:
 *  - the immersive queue is editable: hover/focus reveals remove + move, removal keeps focus in
 *    the queue and updates the list immediately, up/down reorder it, and the playing item is
 *    never an "Up next" row;
 *  - search results are one keyboard listbox: ↓ from the search field enters the list, arrows
 *    move the ring across the flattened groups, Home/End jump, Enter plays/navigates, and the
 *    global ↑/↓ volume shortcuts never fire inside the list.
 */

const ARTIST = "Nils Frahm";
const ALBUM = "All Melody";
const TRACK_COUNT = 16;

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
      "-f", "lavfi", "-i", `sine=frequency=${180 + index * 25}:duration=60`,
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

/** The window volume control has no ARIA slider role yet, so fall back to its rendered fill. */
async function readVolume(page: Page): Promise<string> {
  // Target by accessible name: the player has two sliders now (seek and volume), and
  // `.first()` silently read the seek position before this was fixed.
  const slider = page.locator('.player [role="slider"][aria-label="Volume"]');
  if ((await slider.count()) > 0) {
    const value = await slider.getAttribute("aria-valuenow");
    if (value !== null) return `aria-valuenow=${value}`;
  }
  return `vol-fill=${(await page.locator(".player .vol-fill").getAttribute("style")) ?? "missing"}`;
}

async function waitForArtwork(page: Page): Promise<void> {
  await page.waitForFunction(
    () => Array.from(document.images).every((image) => image.complete),
    null,
    { timeout: 15_000 },
  );
}

/** Reveal a queue row's icon cluster via hover; headless hover state is occasionally dropped. */
async function revealQueueActions(row: Locator): Promise<void> {
  await row.scrollIntoViewIfNeeded();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    // Park the pointer elsewhere first: a hover that lands where the pointer already is can be
    // a no-op, which makes the transition-dependent assertion look broken.
    await row.page().mouse.move(1, 1);
    await row.hover();
    const opacity = await row
      .locator(".np-queue-actions")
      .evaluate((element) => getComputedStyle(element).opacity);
    if (opacity === "1") return;
    await row.page().waitForTimeout(150);
  }
  await expect(row.locator(".np-queue-actions")).toHaveCSS("opacity", "1");
}

async function activeLabel(page: Page): Promise<string | null> {
  return page.evaluate(
    () =>
      document.activeElement?.getAttribute("aria-label") ??
      (document.activeElement?.className ? String(document.activeElement.className) : null),
  );
}

test.describe("queue editing and search keyboard navigation", () => {
  test("edits the immersive up-next queue and roves the search results", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-queue-"));
    const musicDir = join(fixtureRoot, "music");
    makeFixtureLibrary(musicDir, TRACK_COUNT);
    mkdirSync(SCREENS_DIR, { recursive: true });

    const run = await launchZylph();
    try {
      await waitForLog(run, BRIDGE_LOG);
      const pinned = await setWindowContentSize(run, WINDOW.width, WINDOW.height);
      expect(pinned.dpr, "design screenshots must render at 2x").toBe(2);
      await settle(run.page);

      const scan = await run.page.evaluate(async (rootPath: string) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const added = await bridge.roots.add({ path: rootPath });
        if (!added.ok) return { ok: false as const, error: `roots.add: ${added.error}` };

        const started = await bridge.scan.start({ full: true });
        if (!started.ok) return { ok: false as const, error: `scan.start: ${started.error}` };

        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
            return { ok: true as const, summary: status.value.lastSummary };
          }
        }
        return { ok: false as const, error: "scan did not finish within 40s" };
      }, musicDir);
      expect(scan.ok, JSON.stringify(scan)).toBe(true);

      await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
      await expect(run.page.locator(".rows-inner .row")).toHaveCount(TRACK_COUNT);

      // Play the first library row: the queue is the whole album with the cursor on Track 01.
      await run.page.locator(".rows-inner .row").first().click();
      await expect(run.page.locator(".player .np-title")).toHaveText("Track 01", { timeout: 15_000 });
      await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause");

      // ---------- Part 1: immersive queue editing -------------------------------
      await run.page.getByRole("button", { name: "Open now playing" }).click();
      await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
      await run.page.getByRole("button", { name: "Queue", exact: true }).click();
      await expect(run.page.locator(".np-queue-item")).toHaveCount(TRACK_COUNT - 1);
      await expect(run.page.locator(".np-inspector .np-section-value").first()).toHaveText(
        String(TRACK_COUNT - 1),
      );
      await expect(run.page.locator(".np-queue-title").first()).toHaveText("Track 02");
      // "Up next" is strictly after the cursor: the playing track cannot be removed from it.
      // The playing track has its own "Now" row action; it is not an "Up next" row.
      await expect(
        run.page.locator(".np-queue").getByRole("button", { name: "Remove Track 01 from queue" }),
      ).toHaveCount(0);

      // The inspector actually overflows here (15 upcoming rows), so "no jump in scroll" is real.
      const inspectorBody = run.page.locator(".np-inspector-body");
      const scrollBeforeRemove = await inspectorBody.evaluate((element) => element.scrollTop);
      expect(scrollBeforeRemove).toBe(0);

      // Hover reveals the three quiet icons without shifting the row.
      const secondRow = run.page.locator(".np-queue-item").nth(1);
      const rowBoxBefore = await secondRow.boundingBox();
      await revealQueueActions(secondRow);
      const rowBoxAfter = await secondRow.boundingBox();
      expect(rowBoxAfter).toEqual(rowBoxBefore);

      await waitForArtwork(run.page);
      const queueShot = await capture(run.page, join(SCREENS_DIR, "queue-edit.png"));
      expectScreenshotMatchesViewport(queueShot, await viewMetrics(run.page));
      expect(queueShot.width).toBe(WINDOW.width * 2);
      expect(queueShot.height).toBe(WINDOW.height * 2);
      console.log(`[zylph-e2e] queue-edit: ${queueShot.file} (${queueShot.width}x${queueShot.height}, ${queueShot.bytes} bytes)`);

      // Remove Track 03: list updates immediately, count shrinks, focus stays in the queue.
      await run.page.getByRole("button", { name: "Remove Track 03 from queue" }).click();
      await expect(run.page.locator(".np-queue-item")).toHaveCount(TRACK_COUNT - 2);
      await expect(run.page.locator(".np-inspector .np-section-value").first()).toHaveText(
        String(TRACK_COUNT - 2),
      );
      await expect(run.page.getByRole("button", { name: "Remove Track 03 from queue" })).toHaveCount(0);
      await expect.poll(() => activeLabel(run.page)).toBe("Remove Track 04 from queue");
      expect(
        await inspectorBody.evaluate((element) => element.scrollTop),
        "removing a row must not jump the queue scroll position",
      ).toBe(scrollBeforeRemove);

      const beforeMove = await run.page.locator(".np-queue-title").allInnerTexts();
      expect(beforeMove.slice(0, 6)).toEqual([
        "Track 02",
        "Track 04",
        "Track 05",
        "Track 06",
        "Track 07",
        "Track 08",
      ]);
      expect(beforeMove).toHaveLength(TRACK_COUNT - 2);

      // Move Track 05 up one slot; the rendered order changes and focus follows the row.
      await revealQueueActions(run.page.locator(".np-queue-item").nth(2));
      await run.page.getByRole("button", { name: "Move Track 05 up" }).click();
      await expect(run.page.locator(".np-queue-title").nth(1)).toHaveText("Track 05", {
        timeout: 5_000,
      });
      const afterMove = await run.page.locator(".np-queue-title").allInnerTexts();
      expect(afterMove.slice(0, 6)).toEqual([
        "Track 02",
        "Track 05",
        "Track 04",
        "Track 06",
        "Track 07",
        "Track 08",
      ]);
      expect(afterMove).toHaveLength(TRACK_COUNT - 2);
      expect(afterMove).not.toEqual(beforeMove);
      await expect.poll(() => activeLabel(run.page)).toBe("Move Track 05 up");

      // Activating an upcoming row jumps to it; it leaves "Up next" and focus stays in the queue.
      await run.page.locator(".np-queue-row").first().click();
      await expect(run.page.locator(".np-overlay .np-title")).toHaveText("Track 02", {
        timeout: 15_000,
      });
      await expect(run.page.locator(".np-queue-item")).toHaveCount(TRACK_COUNT - 3);
      await expect.poll(() => activeLabel(run.page)).toContain("np-queue-row");

      // ---------- Part 2: search result keyboard navigation ---------------------
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".win", { timeout: 15_000 });
      // Esc is the existing global handler (not duplicated here): it leaves search and clears it.
      await expect(run.page.getByRole("textbox", { name: "Search tracks, albums and artists" })).toHaveValue("");

      await run.page.keyboard.press("Control+k");
      await run.page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "Search tracks, albums and artists",
      );
      await run.page.keyboard.type("Track");
      await run.page.waitForSelector(".search-results .result-row .t-title", { timeout: 15_000 });

      const titles = await run.page.locator(".search-results .result-row .t-title").allInnerTexts();
      expect(titles.length, "search result rows").toBeGreaterThan(0);
      const volumeBefore = await readVolume(run.page);

      // ↓ in the search field hands selection + focus to the list (combobox behaviour).
      await run.page.keyboard.press("ArrowDown");
      await expect(run.page.locator('.search-results [role="option"][aria-selected="true"]')).toHaveCount(1);
      await expect(run.page.locator(".search-results")).toBeFocused();
      const selectedTitle = () =>
        run.page.locator('.search-results .result-row[aria-selected="true"] .t-title').innerText();
      expect(await selectedTitle()).toBe(titles[0]);

      await run.page.keyboard.press("ArrowDown");
      expect(await selectedTitle()).toBe(titles[1]);
      await run.page.keyboard.press("ArrowUp");
      expect(await selectedTitle()).toBe(titles[0]);
      await run.page.keyboard.press("End");
      expect(await selectedTitle()).toBe(titles[titles.length - 1]);
      // The last result is below the fold; End must scroll it into view inside the list.
      await expect(run.page.locator('.search-results .result-row[aria-selected="true"]')).toBeInViewport();
      await run.page.keyboard.press("Home");
      expect(await selectedTitle()).toBe(titles[0]);
      await run.page.keyboard.press("ArrowDown");
      expect(await selectedTitle()).toBe(titles[1]);

      // The active row is visible as a ring, not merely a colour change.
      const ring = await run.page
        .locator('.search-results .result-row[aria-selected="true"]')
        .evaluate((element) => getComputedStyle(element).boxShadow);
      expect(ring).toContain("inset");
      expect(ring).not.toBe("none");

      // Arrows inside the list must not leak to the global seek/volume shortcuts.
      const volumeAfter = await readVolume(run.page);
      expect(volumeAfter, "volume changed while arrowing through search results").toBe(volumeBefore);

      await waitForArtwork(run.page);
      const searchShot = await capture(run.page, join(SCREENS_DIR, "search-nav.png"));
      expectScreenshotMatchesViewport(searchShot, await viewMetrics(run.page));
      expect(searchShot.width).toBe(WINDOW.width * 2);
      expect(searchShot.height).toBe(WINDOW.height * 2);
      console.log(`[zylph-e2e] search-nav: ${searchShot.file} (${searchShot.width}x${searchShot.height}, ${searchShot.bytes} bytes)`);

      // Enter activates the active row: a track starts playing.
      const activateTitle = await selectedTitle();
      await run.page.keyboard.press("Enter");
      await expect(run.page.locator(".player .np-title")).toHaveText(activateTitle, {
        timeout: 15_000,
      });
      await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause");

      // Enter on an album row navigates instead of playing.
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".table .row .t-title", { timeout: 15_000 });
      await run.page.keyboard.press("Control+k");
      await run.page.waitForFunction(
        () => document.activeElement?.getAttribute("aria-label") === "Search tracks, albums and artists",
      );
      await run.page.keyboard.type("All");
      await expect(run.page.locator(".search-results .result-row .t-title").first()).toHaveText(
        "Track 01",
        { timeout: 15_000 },
      );
      // The album row sits last (albums group); ↓ enters the list, End jumps the selection there.
      await run.page.keyboard.press("ArrowDown");
      await run.page.keyboard.press("End");
      await expect(run.page.locator('.search-results [aria-selected="true"] .t-title')).toHaveText(
        "All Melody",
      );
      await run.page.keyboard.press("Enter");
      await expect(run.page.locator(".hero-title")).toHaveText("All Melody", { timeout: 15_000 });

      expectHealthy(run);
    } finally {
      await run.close();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
