import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Interaction features: multi-select + bulk actions, playlist drag-reorder, the
 * immersive seek slider, timed lyrics, sleep-at-end-of-track, and the output-device control.
 */

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const encode = (file: string, title: string, album: string, seconds: number): void => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Round Seven",
      "-metadata", `album=${album}`,
      "-metadata", "track=1",
      file,
    ]);
  };
  encode(join(dir, "01-kite.mp3"), "Kite", "Album A", 3);
  encode(join(dir, "02-bravo.mp3"), "Bravo", "Album A", 3);
  encode(join(dir, "03-charlie.mp3"), "Charlie", "Album B", 30);
  writeFileSync(
    join(dir, "01-kite.lrc"),
    "[ti:Kite]\n[ar:Round Seven]\n[00:00.00]First line\n[00:01.00]Second line\n[00:02.00]Third line\n",
    "utf8",
  );
}

test("interactions: selection, lyrics, seek, playlist drag, sleep, output", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-r7-ui-"));
  const musicDir = join(root, "music");
  makeLibrary(musicDir);
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.evaluate(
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
    const rows = page.locator(".rows-inner .row");
    await expect(rows).toHaveCount(3, { timeout: 20_000 });

    // ---- multi-select + bulk "Add to queue" ---------------------------------------------
    // Shift-click without a preceding plain click selects from the active row without
    // starting playback, so the queue badge below is deterministic.
    await rows.nth(2).click({ modifiers: ["Shift"] });
    const bulkBar = page.locator(".bulk-bar");
    await expect(bulkBar).toBeVisible();
    await expect(bulkBar.locator(".bulk-count")).toHaveText("3 selected");
    await bulkBar.getByRole("button", { name: "Add to queue", exact: true }).click();
    await expect(page.locator(".queue-badge")).toHaveText("3", { timeout: 5_000 });
    await expect(bulkBar).toHaveCount(0);

    // ---- affordances: rail and player-bar controls respond, icon buttons get tooltips -----
    await page.mouse.move(640, 300);
    const navItem = page.locator(".rail .nav-item").first();
    const navBackground = await navItem.evaluate((el) => getComputedStyle(el).backgroundColor);
    await navItem.hover();
    await expect
      .poll(() => navItem.evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe(navBackground);

    const playButton = page.locator(".player .tbtn-main");
    const playBackground = await playButton.evaluate((el) => getComputedStyle(el).backgroundColor);
    await playButton.hover();
    const tooltip = page.locator(".tip");
    await expect(tooltip).toBeVisible({ timeout: 3_000 });
    await expect(tooltip).toContainText(/Play|Pause/);
    await expect
      .poll(() => playButton.evaluate((el) => getComputedStyle(el).backgroundColor))
      .not.toBe(playBackground);
    await page.mouse.move(640, 300);
    await expect(tooltip).toHaveCount(0);
    // Keyboard focus shows the tooltip immediately (no hover delay), Escape dismisses it.
    await playButton.focus();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);

    // ---- lyrics: sidecar lines, click to seek, active-line highlight ----------------------
    await rows.nth(0).click();
    await page.locator(".player .icon-btn[aria-label='Open now playing']").click();
    const overlay = page.locator(".np-overlay");
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await overlay.getByRole("button", { name: "Lyrics", exact: true }).click();
    const lyricLines = overlay.locator(".np-lyrics-line");
    await expect(lyricLines).toHaveCount(3);
    await expect(lyricLines.nth(0)).toHaveClass(/is-active/);
    await lyricLines.nth(2).click();
    await expect(lyricLines.nth(2)).toHaveClass(/is-active/);
    await expect(overlay.locator(".np-seek")).toHaveAttribute("aria-valuenow", "2");

    // ---- immersive seek is a real slider ------------------------------------------------
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);
    await rows.nth(2).click();
    await page.locator(".player .icon-btn[aria-label='Open now playing']").click();
    const seek = overlay.locator(".np-seek");
    await expect(seek).toHaveAttribute("aria-valuemax", "30", { timeout: 10_000 });
    await seek.focus();
    await page.keyboard.press("Home");
    await expect(seek).toHaveAttribute("aria-valuenow", "0");
    await page.keyboard.press("End");
    await expect(seek).toHaveAttribute("aria-valuenow", "30");
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => Number(await seek.getAttribute("aria-valuenow"))).toBeGreaterThan(3);

    // Regression: the thumb must sit exactly on the fill's end. A CSS transition on `left`
    // used to restart every animation frame (the smooth position updates at 60 fps) and
    // stranded the ball behind the fill, badly after a seek.
    const alignment = async (rootSelector: string) =>
      page.evaluate(async (selector) => {
        const root = document.querySelector(selector);
        if (root === null) return { max: 999, transition: "" };
        const fill = root.querySelector(".seek-fill, .np-seek-fill");
        const thumb = root.querySelector(".seek-thumb, .np-seek-thumb");
        if (fill === null || thumb === null) return { max: 999, transition: "" };
        const gaps: number[] = [];
        for (let frame = 0; frame < 40; frame += 1) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const fillRect = fill.getBoundingClientRect();
          const thumbRect = thumb.getBoundingClientRect();
          gaps.push(Math.abs(fillRect.right - (thumbRect.left + thumbRect.width / 2)));
        }
        return { max: Math.max(...gaps), transition: getComputedStyle(thumb).transition };
      }, rootSelector);

    const overlayAlignment = await alignment(".np-seek");
    expect(overlayAlignment.max, "immersive thumb/fill gap").toBeLessThan(1.5);
    expect(overlayAlignment.transition).not.toMatch(/left/);

    await page.keyboard.press("Escape");
    const barAlignment = await alignment(".player .seek");
    expect(barAlignment.max, "player-bar thumb/fill gap").toBeLessThan(1.5);
    expect(barAlignment.transition).not.toMatch(/left/);

    // ---- sleep: end of track ------------------------------------------------------------
    await rows.nth(0).click();
    await page.getByRole("button", { name: "Application menu" }).click();
    await page.getByRole("menuitemradio", { name: "End of track", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "End of track", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.locator(".player .tbtn-main").getAttribute("aria-label"), { timeout: 8_000 })
      .toBe("Play");
    await expect(page.locator(".player .np-title")).toHaveText("Kite");
    // Reset the timer so it cannot leak into the rest of the run.
    await page.getByRole("button", { name: "Application menu" }).click();
    await page.getByRole("menuitemradio", { name: "Off", exact: true }).click();
    await page.keyboard.press("Escape");

    // ---- output device control exists and persists the system default --------------------
    await page.getByRole("button", { name: "Application menu" }).click();
    await page.getByRole("menuitem", { name: "Preferences" }).click();
    const prefs = page.getByRole("heading", { name: "Preferences", level: 1 });
    await expect(prefs).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: "Playback", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Output device", level: 2 })).toBeVisible();
    const deviceSelect = page
      .locator(".pref-block", { has: page.getByRole("heading", { name: "Output device" }) })
      .locator("select");
    await expect(deviceSelect).toHaveValue("default");

    // ---- playlist drag + drop, then drag-reorder ----------------------------------------
    await page.locator(".rail .nav-item").first().click();
    await page.locator(".rail-add").click();
    await page.getByRole("textbox", { name: "New playlist name" }).fill("Roadtrip");
    await page.keyboard.press("Enter");
    await expect(page.locator(".page-title")).toHaveText("Roadtrip", { timeout: 10_000 });
    await page.locator(".rail .nav-item").first().click();
    await expect(rows).toHaveCount(3);

    // Drag a row onto the playlist in the rail: the rail item accepts track drops.
    const playlistNav = page.locator(".rail .nav-item", { hasText: "Roadtrip" });
    await rows.nth(0).dragTo(playlistNav);
    await expect(playlistNav.locator(".count")).toHaveText("1", { timeout: 10_000 });

    // Add the rest through the bulk bar, then reorder by dragging.
    await rows.nth(0).click();
    await rows.nth(2).click({ modifiers: ["Shift"] });
    await page.locator(".bulk-bar").getByRole("button", { name: "Add to playlist", exact: true }).click();
    await page.locator(".bulk-menu").getByRole("menuitem", { name: /Roadtrip/ }).click();
    await playlistNav.click();
    const playlistRows = page.locator(".playlist-row");
    await expect(playlistRows).toHaveCount(3, { timeout: 10_000 });
    const titles = playlistRows.locator(".t-title");
    const before = await titles.allInnerTexts();
    await playlistRows.nth(0).dragTo(playlistRows.nth(2), { targetPosition: { x: 40, y: 4 } });
    await expect
      .poll(async () => (await titles.allInnerTexts()).join("|"), { timeout: 10_000 })
      .not.toBe(before.join("|"));
    const after = await titles.allInnerTexts();
    expect(after.length).toBe(3);
    expect(new Set(after)).toEqual(new Set(before));

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
