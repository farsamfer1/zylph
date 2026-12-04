import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import {
  SCREENS_DIR,
  WINDOW,
  capture,
  expectScreenshotMatchesViewport,
  expectHealthy,
  launchZylph,
  setWindowContentSize,
  settle,
  viewMetrics,
} from "./helpers";

/**
 * Preferences (app menu → Preferences, ⌘,):
 *  - reachable from the titlebar menu, not the rail,
 *  - appearance controls genuinely change the design (theme, accent, density, motion),
 *  - choices persist across a renderer reload,
 *  - playback preferences drive the engine's settings,
 *  - Library links to folder management instead of duplicating it.
 */

function makeFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=260:duration=4",
    "-c:a", "libmp3lame", "-q:a", "6", "-id3v2_version", "3",
    "-metadata", "title=Pref Track",
    "-metadata", "artist=Pref Artist",
    "-metadata", "album=Pref Album",
    join(dir, "pref.mp3"),
  ]);
}

test("preferences are reachable, real, persistent and keep folders in their own screen", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-prefs-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    const version = await run.page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const info = await bridge.app.info();
      return info.ok ? info.value.version : "";
    });
    expect(version).toMatch(/^\d+\.\d+\.\d+/);

    // The menu is next to the window controls and owns the app-level screens.
    await run.page.getByRole("button", { name: "Application menu" }).click();
    await run.page.screenshot({ path: join(SCREENS_DIR, "app-menu.png") });
    await run.page.getByRole("menuitem", { name: "Preferences" }).click();
    await expect(run.page.getByRole("heading", { name: "Preferences" })).toBeVisible({
      timeout: 10_000,
    });
    await expect(run.page.locator(".rail")).toBeVisible();
    // The rail owns library management, not app preferences.
    await expect(run.page.getByRole("button", { name: /^Folders/ })).toBeVisible();

    // ---- Appearance: theme ------------------------------------------------------------------
    const html = run.page.locator("html");
    await run.page.getByRole("radio", { name: /^OLED/ }).click();
    await expect(html).toHaveAttribute("data-theme", "oled");
    await expect(run.page.getByRole("radio", { name: /^OLED/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // True black really is black.
    const appBg = await run.page
      .locator(".app, .stage, body")
      .first()
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(appBg, "OLED canvas is black").toBe("rgb(0, 0, 0)");

    // Radiogroups behave like real radios: one tab stop, arrows move and select.
    await run.page.getByRole("radio", { name: /^Dark/ }).click();
    await run.page.getByRole("radio", { name: /^Dark/ }).focus();
    await run.page.keyboard.press("ArrowRight");
    await expect(run.page.getByRole("radio", { name: /^OLED/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await run.page.keyboard.press("Home");
    await expect(run.page.getByRole("radio", { name: /^Dark/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // Continue with the theme assertions below.
    await run.page.getByRole("radio", { name: /^OLED/ }).click();

    // ---- Accent -----------------------------------------------------------------------------
    await run.page.getByRole("radio", { name: "Sage" }).click();
    await expect(html).toHaveAttribute("data-accent", "sage");
    const accent = await run.page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--amber").trim().toLowerCase(),
    );
    expect(accent).toBe("#9cb08f");

    // ---- Density ----------------------------------------------------------------------------
    await run.page.getByRole("radio", { name: "Compact" }).click();
    await expect(html).toHaveAttribute("data-density", "compact");
    const rowHeight = await run.page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--row-h").trim(),
    );
    expect(rowHeight).toBe("38px");

    // ---- Motion -----------------------------------------------------------------------------
    const motion = run.page.getByRole("switch", { name: "Animations" });
    await expect(motion).toHaveAttribute("aria-checked", "true");
    await motion.click();
    await expect(html).toHaveAttribute("data-motion", "off");
    const duration = await run.page.locator(".stage").evaluate((element) =>
      getComputedStyle(element).animationDuration,
    );
    expect(Number.parseFloat(duration), "motion off collapses durations").toBeLessThan(0.01);

    // Choices survive a renderer reload (stored as appearance, not session).
    await run.page.reload();
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await expect(run.page.locator("html")).toHaveAttribute("data-theme", "oled");
    await expect(run.page.locator("html")).toHaveAttribute("data-accent", "sage");

    // Restore sane defaults for the screenshot and the playback checks.
    await run.page.getByRole("button", { name: "Application menu" }).click();
    await run.page.getByRole("menuitem", { name: "Preferences" }).click();
    await run.page.getByRole("radio", { name: /^Dark/ }).click();
    await run.page.getByRole("radio", { name: "Amber" }).click();
    await run.page.getByRole("radio", { name: "Comfortable" }).click();
    await run.page.getByRole("switch", { name: "Animations" }).click();

    // ---- Light themes ----------------------------------------------------------------------
    await run.page.getByRole("radio", { name: /^Paper/ }).click();
    await expect(run.page.locator("html")).toHaveAttribute("data-theme", "paper");
    const paperBackground = await run.page
      .locator(".win")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(paperBackground, "Paper is ink-on-cream, not an inversion").toBe("rgb(244, 240, 231)");
    // Let the 110ms colour transitions finish before the design capture.
    await run.page.waitForTimeout(400);
    await run.page.screenshot({ path: join(SCREENS_DIR, "preferences-paper.png") });

    await run.page.getByRole("radio", { name: /^Porcelain/ }).click();
    await expect(run.page.locator("html")).toHaveAttribute("data-theme", "porcelain");
    const porcelainBackground = await run.page
      .locator(".win")
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(porcelainBackground).toBe("rgb(247, 247, 245)");
    // Light themes flip the ink and keep the accent logic; they are not an inversion.
    const ink = await run.page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--paper").trim().toLowerCase(),
    );
    expect(ink, "porcelain ink is near-black").toBe("#171714");
    const primaryFill = await run.page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--btn-primary").trim().toLowerCase(),
    );
    expect(primaryFill, "primary action is ink on light themes").toBe("#1b1b18");

    // Back to the default for the remaining sections and screenshots.
    await run.page.getByRole("radio", { name: /^Dark/ }).click();

    // ---- Playback ---------------------------------------------------------------------------
    await run.page.getByRole("button", { name: "Playback", exact: true }).click();
    const range = run.page.getByRole("slider", { name: "Crossfade duration" });
    await range.focus();
    await run.page.keyboard.press("Home");
    for (let step = 0; step < 10; step += 1) await run.page.keyboard.press("ArrowRight");
    await expect(run.page.locator(".pref-figure")).toContainText("5.0 s");
    await run.page.getByRole("radio", { name: "Album", exact: true }).click();
    await expect(run.page.getByRole("radio", { name: "Album", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const equalizer = run.page.getByRole("switch", { name: "Equalizer" });
    const eqBefore = await equalizer.getAttribute("aria-checked");
    await equalizer.click();
    await expect(equalizer).toHaveAttribute("aria-checked", eqBefore === "true" ? "false" : "true");

    // ---- Keyboard ---------------------------------------------------------------------------
    await run.page.getByRole("button", { name: "Keyboard", exact: true }).click();
    await expect(run.page.locator("kbd").first()).toBeVisible();
    await expect(run.page.locator("kbd", { hasText: "⌘K" })).toBeVisible();

    // ---- About ------------------------------------------------------------------------------
    await run.page.getByRole("button", { name: "About", exact: true }).click();
    await expect(run.page.locator(".pref-block")).toContainText(version);

    // ---- Library links to folder management ------------------------------------------------
    await run.page.getByRole("button", { name: "Library", exact: true }).click();
    await run.page.getByRole("button", { name: "Manage folders" }).click();
    await expect(run.page.getByRole("heading", { name: "Folders", level: 1 })).toBeVisible({ timeout: 10_000 });

    // Back to Appearance for the design capture.
    await run.page.getByRole("button", { name: "Application menu" }).click();
    await run.page.getByRole("menuitem", { name: "Preferences" }).click();
    const pinned = await setWindowContentSize(run, WINDOW.width, WINDOW.height);
    expect(pinned.width).toBe(WINDOW.width);
    await settle(run.page);
    const metrics = await viewMetrics(run.page);
    const shot = await capture(run.page, join(SCREENS_DIR, "preferences.png"));
    expectScreenshotMatchesViewport(shot, metrics);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
