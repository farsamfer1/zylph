import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createBenchLibrary } from "./bench-fixture";
import {
  SCREENS_DIR,
  capture,
  expectScreenshotMatchesViewport,
  launchZylph,
  settle,
  viewMetrics,
} from "./helpers";

/**
 * First-run onboarding. The screen is a one-time setup page, not a wizard: it introduces the
 * app, takes a folder or files, and gets out of the way. It must appear exactly once per
 * profile, never on a profile that already has a library, and be reopenable from About.
 */

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const encode = (file: string, title: string, seconds: number): void => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=300:duration=${seconds}`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Welcome",
      "-metadata", "album=First Run",
      "-metadata", "track=1",
      file,
    ]);
  };
  encode(join(dir, "01-harbour.mp3"), "Harbour Lights", 2);
  encode(join(dir, "02-tide.mp3"), "Tide Marks", 2);
}

test("first launch shows the welcome screen once and Later is remembered", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-welcome-home-"));
  const run = await launchZylph({ sandboxHome, welcome: "show" });
  const { page } = run;
  try {
    await page.waitForSelector(".welcome", { timeout: 20_000 });

    // Copy, brand and the two real actions.
    await expect(page.locator(".welcome-brand")).toContainText("Zylph");
    await expect(page.locator(".welcome-title")).toHaveText("Your music, where it already is.");
    await expect(page.locator(".welcome-sub")).toContainText("never touches the files");
    await expect(page.getByRole("button", { name: "Choose a folder…" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add files…" })).toBeVisible();
    // Six sleeves come from the app's own generated-cover system.
    await expect(page.locator(".welcome-sleeve")).toHaveCount(6);

    // No shell furniture: the welcome screen is not the library with an overlay on it.
    await expect(page.locator(".rail")).toHaveCount(0);
    await expect(page.locator(".player")).toHaveCount(0);

    // The primary action owns initial focus (Enter starts the setup flow).
    await expect(page.getByRole("button", { name: "Choose a folder…" })).toBeFocused();

    await settle(page);
    const shot = await capture(page, join(SCREENS_DIR, "welcome.png"));
    expectScreenshotMatchesViewport(shot, await viewMetrics(page));

    await page.locator(".welcome-later").click();
    await page.waitForSelector(".rail", { timeout: 15_000 });
    await expect(page.locator(".welcome")).toHaveCount(0);

    // About can reopen it without clearing the persisted "seen" flag.
    await page.keyboard.press("Control+,");
    await page.waitForSelector(".prefs", { timeout: 15_000 });
    await page.locator(".prefs-nav button", { hasText: "About" }).click();
    await page.getByRole("button", { name: "Show the welcome screen" }).click();
    await page.waitForSelector(".welcome", { timeout: 15_000 });
    await page.locator(".welcome-later").click();
    await page.waitForSelector(".rail", { timeout: 15_000 });

    // A relaunch with the same profile goes straight to the library.
    await run.close();
    const again = await launchZylph({ sandboxHome, welcome: "show" });
    try {
      await again.page.waitForSelector(".rail", { timeout: 20_000 });
      await expect(again.page.locator(".welcome")).toHaveCount(0);
    } finally {
      await again.close();
    }
  } finally {
    await run.close().catch(() => undefined);
    rmSync(sandboxHome, { recursive: true, force: true });
  }
});

test("choosing a folder starts the real scan and opens the library", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-welcome-"));
  const musicDir = join(root, "music");
  makeLibrary(musicDir);
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-welcome-home-"));
  const run = await launchZylph({ sandboxHome, welcome: "show" });
  const { page } = run;
  try {
    await page.waitForSelector(".welcome", { timeout: 20_000 });

    // Only the welcome screen's own folder picker is involved: stub it to the fixture.
    await run.app.evaluate(({ dialog }, dir) => {
      (dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
        canceled: false,
        filePaths: [dir],
      });
    }, musicDir);

    await page.getByRole("button", { name: "Choose a folder…" }).click();
    await page.waitForSelector(".rail", { timeout: 20_000 });
    await page.waitForSelector(".rows-inner .row .t-title", { timeout: 45_000 });
    await expect(page.locator(".welcome")).toHaveCount(0);

    const titles = await page.locator(".rows-inner .row .t-title").allInnerTexts();
    expect(titles.sort()).toEqual(["Harbour Lights", "Tide Marks"]);

    // With a library in the profile, the first-run screen can never appear again by itself.
    await run.close();
    const again = await launchZylph({ sandboxHome, welcome: "show" });
    try {
      await again.page.waitForSelector(".rows-inner .row .t-title", { timeout: 45_000 });
      await expect(again.page.locator(".welcome")).toHaveCount(0);
    } finally {
      await again.close();
    }
  } finally {
    await run.close().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
    rmSync(sandboxHome, { recursive: true, force: true });
  }
});

test("a pre-rename profile is migrated instead of losing the library", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-migration-home-"));
  // The old build named everything "Timbre": profile at <config>/Timbre, database timbre.db.
  const legacyDir = join(sandboxHome, "config", "Timbre");
  createBenchLibrary(legacyDir, 500);
  renameSync(join(legacyDir, "zylph.db"), join(legacyDir, "timbre.db"));
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(join(legacyDir, `zylph.db${suffix}`))) {
      renameSync(join(legacyDir, `zylph.db${suffix}`), join(legacyDir, `timbre.db${suffix}`));
    }
  }

  // No ZYLP_USER_DATA_DIR (test-suite override) so the real app-path migration runs against the
  // isolated HOME/XDG_CONFIG_HOME: the profile must move to <config>/Zylph and open the index.
  const run = await launchZylph({ sandboxHome, userDataDir: "" });
  const { page } = run;
  try {
    await page.waitForSelector(".rows-inner .row .t-title", { timeout: 45_000 });
    await expect(page.locator(".page-meta").first()).toContainText("500");

    const migrated = join(sandboxHome, "config", "Zylph");
    expect(existsSync(join(migrated, "zylph.db")), "migrated database").toBe(true);
    expect(existsSync(join(legacyDir, "timbre.db")), "old database moved").toBe(false);
  } finally {
    await run.close();
    rmSync(sandboxHome, { recursive: true, force: true });
  }
});
