import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Keyboard and control ownership regressions found by using the app:
 *
 *  - "/" must be typeable text inside inputs ("AC/DC", "24/7"), and still focus search from the
 *    page itself.
 *  - an open menu owns the keyboard: J/K/M behind it must not move the transport, arrows must
 *    walk the menu, Escape must close it and hand focus back to the button that opened it.
 *  - Enter on a row's actions button opens that menu; it must not be swallowed by the list's
 *    "Enter plays the active row" binding.
 *  - the immersive audio inspector is a view of the engine's settings: crossfade, EQ curve and
 *    ReplayGain must still be there (and shown) when it is reopened.
 */

const TITLE = "AC/DC — Back in Black";

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const encode = (file: string, title: string, artist: string, track: number): void => {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${240 + track * 40}:duration=30`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", `artist=${artist}`,
      "-metadata", "album=Ownership Album",
      "-metadata", `track=${track}`,
      file,
    ]);
  };
  encode(join(dir, "01.mp3"), TITLE, "AC/DC", 1);
  encode(join(dir, "02.mp3"), "Bravo", "Bravo Artist", 2);
  encode(join(dir, "03.mp3"), "Charlie", "Charlie Artist", 3);
}

test("ctrl+arrow-left stays inside a text field instead of navigating back", async () => {
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });

    // Create a playlist so there is history to go back to and a rename field to type in.
    await page.locator(".rail-add").click();
    const name = page.getByRole("textbox", { name: "New playlist name" });
    await name.fill("Caret test");
    await name.press("Enter");
    await expect(page.locator(".page-title")).toHaveText("Caret test", { timeout: 10_000 });

    // A second navigation makes back() meaningful: the bug left the playlist page and would
    // discard the active edit (Ctrl+Left is the word-left chord on Linux/Windows).
    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
    await page.locator(".rail .nav-item", { hasText: "Caret test" }).click();
    await expect(page.locator(".page-title")).toHaveText("Caret test");

    await page.getByRole("button", { name: "Playlist actions" }).click();
    await page.getByRole("menuitem", { name: "Rename playlist…" }).click();
    const rename = page.getByRole("textbox", { name: "Playlist name" });
    await rename.fill("Caret test edited");
    await page.keyboard.press("Control+ArrowLeft");

    await expect(rename).toBeVisible();
    await expect(rename).toHaveValue("Caret test edited");
    await expect(page.locator(".page-title-input")).toBeVisible();

    await page.keyboard.press("Escape");
    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("typing, menus and the audio inspector keep their own state", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-input-"));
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
    await page.waitForSelector(".rows-inner .row", { timeout: 20_000 });

    // ---- "/" is text inside a text field -------------------------------------------------
    const search = page.getByRole("textbox", { name: "Search tracks, albums and artists" });
    await search.click();
    await page.keyboard.type("AC/DC", { delay: 15 });
    await expect(search).toHaveValue("AC/DC");
    // Leaving search with Escape keeps the shortcut honest for the next surface.
    await page.keyboard.press("Escape");
    await page.waitForSelector(".rows-inner .row", { timeout: 10_000 });

    // ---- "/" does not hijack a playlist name ---------------------------------------------
    await page.locator(".rail-add").click();
    const railName = page.getByRole("textbox", { name: "New playlist name" });
    await railName.click();
    await page.keyboard.type("AC/DC 24/7", { delay: 15 });
    await expect(railName).toHaveValue("AC/DC 24/7");
    await expect(page.getByRole("heading", { name: "All tracks", level: 1 })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".rail-create input")).toHaveCount(0);

    // ---- Enter on a row's actions button opens its menu ----------------------------------
    const firstRow = page.locator(".rows-inner .row").first();
    await firstRow.click();
    await expect(page.locator(".player .np-title")).toHaveText(TITLE, { timeout: 10_000 });

    const rowMenuButton = firstRow.locator(".row-menu");
    await rowMenuButton.focus();
    await page.keyboard.press("Enter");
    const menu = page.locator(".track-menu");
    await expect(menu).toBeVisible();
    const focusedInMenu = await page.evaluate(() => {
      const active = document.activeElement;
      return active !== null && active.closest(".track-menu") !== null && active.getAttribute("role") === "menuitem";
    });
    expect(focusedInMenu, "focus moves into the opened menu").toBe(true);

    // ---- an open menu owns the keyboard ---------------------------------------------------
    const firstItemText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    await page.keyboard.press("ArrowDown");
    const secondItemText = await page.evaluate(() => document.activeElement?.textContent ?? "");
    expect(secondItemText).not.toBe(firstItemText);

    // J would be "next track" for the global layer; behind a menu it must be inert.
    await page.keyboard.press("j");
    await page.waitForTimeout(500);
    await expect(page.locator(".player .np-title")).toHaveText(TITLE);

    // Escape closes it and returns focus to the opener, not to <body>.
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(rowMenuButton).toBeFocused();

    // ---- the audio inspector reflects the engine -----------------------------------------
    await page.locator(".player .icon-btn[aria-label='Open now playing']").click();
    const overlay = page.locator(".np-overlay");
    await expect(overlay).toBeVisible({ timeout: 10_000 });

    const crossfade = overlay.locator('.np-row input[type="range"]').first();
    await crossfade.evaluate((element) => {
      // React tracks the DOM value through its own setter: assign through the prototype
      // descriptor so the synthetic onChange actually fires.
      const input = element as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "3000");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(overlay.locator(".np-row-value").first()).toHaveText("3.0 s");

    await overlay.getByRole("button", { name: "Warm", exact: true }).click();
    await expect(overlay.locator(".np-eq-band").first()).toHaveAttribute("aria-valuenow", "3");
    await overlay.getByRole("button", { name: "track", exact: true }).click();
    await expect(overlay.getByRole("button", { name: "track", exact: true })).toHaveClass(/is-on/);

    // Close and reopen: the inspector must still show what the engine is actually doing.
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);
    await page.keyboard.press("f");
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay.locator('.np-row input[type="range"]').first()).toHaveValue("3000");
    await expect(overlay.locator(".np-row-value").first()).toHaveText("3.0 s");
    await expect(overlay.locator(".np-eq-band").first()).toHaveAttribute("aria-valuenow", "3");
    await expect(overlay.getByRole("button", { name: "Warm", exact: true })).toHaveClass(/is-on/);
    await expect(overlay.getByRole("button", { name: "track", exact: true })).toHaveClass(/is-on/);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
