import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * The customisation surface (Preferences → Appearance / Library):
 * each control must change the live design (data attributes + tokens) or the table itself,
 * and the choices must survive a reload.
 */

const TITLES = ["Zeta", "Alpha", "Mid"];

function makeTracks(dir: string): void {
  mkdirSync(dir, { recursive: true });
  TITLES.forEach((title, index) => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${240 + index * 60}:duration=20`,
      "-c:a", "libmp3lame", "-q:a", "6", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Custom Artist",
      "-metadata", "album=Custom Album",
      "-metadata", `track=${index + 1}`,
      "-metadata", "date=2023",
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

async function openPreferences(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Application menu" }).click();
  await page.getByRole("menuitem", { name: "Preferences" }).click();
  await page.waitForSelector(".prefs", { timeout: 15_000 });
}

test("appearance and library customisation change the live design and persist", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-custom-"));
  const musicDir = join(root, "music");
  makeTracks(musicDir);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await scan(run.page, musicDir);
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await openPreferences(run.page);

    // ---- Settings search ---------------------------------------------------------------------
    const search = run.page.getByRole("searchbox", { name: "Search settings" });
    await search.fill("corners");
    await expect(run.page.locator(".prefs-nav button")).toHaveCount(1);
    await expect(run.page.locator(".prefs-nav button").first()).toHaveText("Appearance");
    await run.page.keyboard.press("Enter");
    await search.fill("");
    await expect(run.page.locator(".prefs-nav button")).toHaveCount(5);

    const html = run.page.locator("html");
    const token = (name: string) =>
      run.page.evaluate(
        (variable) => getComputedStyle(document.documentElement).getPropertyValue(variable).trim(),
        name,
      );

    // ---- Accent intensity --------------------------------------------------------------------
    await run.page.getByRole("radio", { name: "Vivid" }).click();
    await expect(html).toHaveAttribute("data-accent-intensity", "vivid");
    const vividWash = await token("--amber-wash");
    // The token itself is a color-mix() expression in the vivid preset.
    expect(vividWash).toContain("22%");

    // ---- Reading comfort ---------------------------------------------------------------------
    const contrastBefore = await token("--paper-3");
    await run.page.getByRole("switch", { name: "High contrast text" }).click();
    await expect(html).toHaveAttribute("data-contrast", "high");
    expect(await token("--paper-3")).not.toBe(contrastBefore);

    await run.page.getByRole("switch", { name: "Artwork in the player bar" }).click();
    await expect(html).toHaveAttribute("data-player-art", "off");
    const npArtDisplay = await run.page
      .locator(".np-art")
      .first()
      .evaluate((element) => getComputedStyle(element).display).catch(() => "none");
    expect(npArtDisplay).toBe("none");

    await run.page.getByRole("radio", { name: "Row tint" }).click();
    await expect(html).toHaveAttribute("data-playing", "tint");

    // Density lives here too and now has a third step.
    await run.page.getByRole("radio", { name: "Dense" }).click();
    await expect(html).toHaveAttribute("data-density", "dense");
    expect(await token("--row-h")).toBe("32px");

    await run.page.waitForTimeout(250);
    await run.page.screenshot({ path: join(SCREENS_DIR, "preferences-customisation.png") });

    // ---- Library columns, artwork, numerals, default order ----------------------------------
    await run.page.getByRole("button", { name: "Library", exact: true }).click();
    await run.page.getByRole("switch", { name: "Year column" }).click();
    await run.page.getByRole("switch", { name: "Plays column" }).click();
    await run.page.getByRole("switch", { name: "Artwork in rows" }).click();
    await expect(html).toHaveAttribute("data-artwork-rows", "off");

    await run.page.getByLabel("Default sort field").selectOption("title");
    await run.page.getByRole("radio", { name: "Ascending" }).click();

    // ---- Playback: seek steps persist -------------------------------------------------------
    await run.page.getByRole("button", { name: "Playback", exact: true }).click();
    await run.page.getByRole("radio", { name: "10 s" }).click();
    const storedSeek = await run.page.evaluate(() =>
      localStorage.getItem("zylph.playback.v1"),
    );
    expect(storedSeek).toContain("10000");

    // The library table follows immediately.
    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await expect(
      run.page.getByRole("columnheader", { name: /Year/ }),
      "Year column header",
    ).toBeVisible();
    await expect(run.page.getByRole("columnheader", { name: /Plays/ })).toBeVisible();
    await expect
      .poll(() => run.page.locator(".rows-inner .row .t-title").first().innerText(), {
        timeout: 10_000,
      })
      .toBe("Alpha");
    // The Dense preference reaches the virtualised rows themselves, not just the token.
    await expect
      .poll(async () => (await run.page.locator(".rows-inner .row").first().boundingBox())?.height, {
        timeout: 10_000,
      })
      .toBe(32);
    await run.page.screenshot({ path: join(SCREENS_DIR, "tracks-customised.png") });

    // ---- Choices survive a reload ------------------------------------------------------------
    await run.page.reload();
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await run.page.waitForTimeout(300);
    await expect(run.page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(run.page.locator("html")).toHaveAttribute("data-density", "dense");
    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Alpha");

    // ---- Reset restores the designed defaults ------------------------------------------------
    await openPreferences(run.page);
    await run.page.getByRole("button", { name: "Reset appearance to defaults" }).click();
    await expect(run.page.locator("html")).toHaveAttribute("data-accent-intensity", "standard");
    await expect(run.page.locator("html")).toHaveAttribute("data-density", "comfortable");
    await expect(run.page.locator("html")).toHaveAttribute("data-player-art", "on");
    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row", { timeout: 20_000 });
    await expect
      .poll(async () => (await run.page.locator(".rows-inner .row").first().boundingBox())?.height, {
        timeout: 10_000,
      })
      .toBe(44);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
