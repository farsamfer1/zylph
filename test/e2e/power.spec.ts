import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * Power-user surface: sortable column headers, right-click row menus with "Play next",
 * the sleep timer in the app menu, and the shortcuts an experienced user reaches for
 * ("/" to search, G-chords to move between surfaces).
 */

const TRACKS = ["Zeta", "Alpha", "Mid"];
const ALBUM = "Power Album";

function makeTracks(dir: string): void {
  mkdirSync(dir, { recursive: true });
  TRACKS.forEach((title, index) => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${240 + index * 60}:duration=20`,
      "-c:a", "libmp3lame", "-q:a", "6", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Power Artist",
      "-metadata", `album=${ALBUM}`,
      "-metadata", `track=${index + 1}`,
      join(dir, `${title}.mp3`),
    ]);
  });
}

async function scan(page: Page, dir: string): Promise<void> {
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

test("power surface: headers, context menu, play next, sleep timer, shortcuts", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-power-"));
  const musicDir = join(root, "music");
  makeTracks(musicDir);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await scan(run.page, musicDir);
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // ---- Sortable headers ------------------------------------------------------------------
    const titleHeader = run.page.getByRole("columnheader", { name: /Title/ });
    const headerButton = titleHeader.getByRole("button", { name: /Title/ });
    const firstTitle = () => run.page.locator(".rows-inner .row .t-title").first().innerText();
    // Default sort is Recently added; the header becomes the sorted column on click.
    await run.page.getByRole("button", { name: /^Sort by/ }).click();
    await run.page.getByRole("menuitemradio", { name: "Title" }).click();
    await expect(titleHeader).toHaveAttribute("aria-sort", "ascending", { timeout: 10_000 });
    await expect.poll(firstTitle).toBe("Alpha");
    // Sort motion: rows lift while the order changes, then settle back.
    await headerButton.click();
    await expect
      .poll(async () => run.page.locator(".row.is-lifted").count(), { timeout: 3_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => run.page.locator(".row.is-lifted").count(), { timeout: 4_000 })
      .toBe(0);
    await expect(titleHeader).toHaveAttribute("aria-sort", "descending", { timeout: 10_000 });
    await expect.poll(firstTitle).toBe("Zeta");

    // Regression: the virtualiser positions rows with `transform: translateY(...)`. The sort
    // animation must use the independent `translate` property — writing `transform` there used to
    // collapse all rows on top of each other permanently.
    const geometryOf = () =>
      run.page.locator(".rows-inner .row").evaluateAll((rows) =>
        rows
          .map((row) => {
            const box = row.getBoundingClientRect();
            return {
              top: Math.round(box.top),
              bottom: Math.round(box.bottom),
              transform: (row as HTMLElement).style.transform,
              translate: (row as HTMLElement).style.translate,
            };
          })
          .sort((a, b) => a.top - b.top),
      );
    const settled = await geometryOf();
    expect(settled.length).toBeGreaterThan(2);
    for (let index = 1; index < settled.length; index += 1) {
      expect(
        settled[index]!.top,
        `row ${index + 1} must not overlap row ${index}`,
      ).toBeGreaterThanOrEqual(settled[index - 1]!.bottom - 1);
    }
    expect(
      settled.every((row) => row.transform.includes("translateY")),
      "virtual transforms survive the animation",
    ).toBe(true);
    expect(settled.every((row) => row.translate === ""), "animation leaves no offsets behind").toBe(
      true,
    );

    // Sorting a second time (direction flip) must behave the same way.
    await headerButton.click();
    await expect
      .poll(async () => run.page.locator(".row.is-lifted").count(), { timeout: 3_000 })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => run.page.locator(".row.is-lifted").count(), { timeout: 4_000 })
      .toBe(0);
    const again = await geometryOf();
    for (let index = 1; index < again.length; index += 1) {
      expect(again[index]!.top).toBeGreaterThanOrEqual(again[index - 1]!.bottom - 1);
    }
    // Put the column back in descending order for the rest of this scenario.
    await headerButton.click();
    await expect(titleHeader).toHaveAttribute("aria-sort", "descending", { timeout: 10_000 });

    await headerButton.click();
    await expect(titleHeader).toHaveAttribute("aria-sort", "ascending", { timeout: 10_000 });

    // ---- Right-click row menu + Play next ---------------------------------------------------
    await run.page.locator(".rows-inner .row", { hasText: "Zeta" }).click();
    await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause", {
      timeout: 15_000,
    });
    await run.page.locator(".rows-inner .row", { hasText: "Mid" }).click({ button: "right" });
    const menu = run.page.getByRole("menu", { name: "Track actions" });
    await expect(menu).toBeVisible({ timeout: 10_000 });
    await run.page.getByRole("menuitem", { name: "Play next" }).click();

    // The up-next list now starts with the track queued to play next.
    await run.page.keyboard.press("q");
    await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
    await expect(run.page.locator(".np-queue-title").nth(0)).toHaveText("Mid", {
      timeout: 10_000,
    });
    await run.page.keyboard.press("Escape");
    await run.page.waitForSelector(".win", { timeout: 15_000 });

    // ---- Sleep timer ------------------------------------------------------------------------
    await run.page.getByRole("button", { name: "Application menu" }).click();
    await run.page.getByRole("menuitemradio", { name: "15 minutes" }).click();
    await expect(run.page.getByRole("menuitemradio", { name: "15 minutes" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(run.page.locator(".app-menu-label-value")).toContainText(/Sleep in 14:\d\d/, {
      timeout: 5_000,
    });
    await run.page.screenshot({ path: join(SCREENS_DIR, "app-menu-sleep.png") });
    await run.page.getByRole("menuitemradio", { name: "Off", exact: true }).click();
    await expect(run.page.locator(".app-menu-label-value")).toHaveCount(0);
    await run.page.keyboard.press("Escape");

    // ---- Shortcuts --------------------------------------------------------------------------
    await run.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await run.page.keyboard.press("/");
    await expect(run.page.getByRole("textbox", { name: "Search tracks, albums and artists" })).toBeFocused({
      timeout: 10_000,
    });
    await run.page.keyboard.press("Escape");
    await run.page.waitForSelector(".rows-inner .row", { timeout: 15_000 });
    // G then L jumps to Loved from anywhere.
    await run.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await run.page.keyboard.press("g");
    await run.page.keyboard.press("l");
    await expect(run.page.getByRole("heading", { name: "Loved", level: 1 })).toBeVisible({
      timeout: 10_000,
    });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
