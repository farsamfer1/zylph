import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * Loved end to end (migration v2): the row menu reflects the current state, toggling updates
 * the rail count and the Loved screen, and un-loving empties it again. The list is persisted
 * in SQLite, so this also proves the new migration runs on a real app profile.
 */

function makeFixture(dir: string, trackCount: number): void {
  mkdirSync(dir, { recursive: true });
  for (let index = 1; index <= trackCount; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${240 + index * 35}:duration=2`,
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=Loved Track ${index}`,
      "-metadata", "artist=Loved Artist",
      "-metadata", "album=Loved Album",
      "-metadata", `track=${index}`,
      join(dir, `l-${index}.mp3`),
    ]);
  }
}

test("removing a track from the library refreshes the Loved list it was shown in", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-loved-remove-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir, 2);
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) throw new Error(added.error);
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
      }
      throw new Error("scan did not finish");
    }, musicDir);
    await page.waitForSelector(".rows-inner .row", { timeout: 20_000 });

    await page.getByRole("button", { name: "Actions for Loved Track 1" }).click();
    await page.getByRole("menuitem", { name: "Add to Loved" }).click();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: /^Loved/ }).click();
    await page.waitForSelector(".rows-inner .row", { timeout: 15_000 });
    const railCount = page.locator(".rail .nav-item", { hasText: "Loved" }).locator(".count");
    await expect(railCount).toHaveText("1");

    // The row menu's removal deletes the index row and its favorites entry. The Loved view
    // owns a fetched array, so it must refetch instead of keeping the dead row on screen.
    await page.getByRole("button", { name: "Actions for Loved Track 1" }).click();
    await page.getByRole("menuitem", { name: "Remove from library…" }).click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();

    await expect(page.locator(".stage-empty .es-title")).toHaveText("Nothing loved yet", {
      timeout: 15_000,
    });
    await expect(page.locator(".rows-inner .row")).toHaveCount(0);
    await expect(railCount).toHaveCount(0);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeping a track in the row menu confirmation returns focus to the menu item", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-loved-keepfocus-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir, 1);
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) throw new Error(added.error);
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
      }
      throw new Error("scan did not finish");
    }, musicDir);
    await page.waitForSelector(".rows-inner .row", { timeout: 20_000 });

    await page.getByRole("button", { name: "Actions for Loved Track 1" }).click();
    await page.getByRole("menuitem", { name: "Remove from library…" }).click();
    await page.getByRole("button", { name: "Keep", exact: true }).click();

    // The confirmation (and its focused Keep button) unmounts; focus must return to the
    // "Remove from library…" item instead of falling to <body> inside an open menu.
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""))
      .toBe("Remove from library…");
    await expect(page.locator(".rows-inner .row")).toHaveCount(1);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("loving a track updates the rail count, the Loved screen and can be undone", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-loved-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir, 3);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const scan = await run.page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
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
    }, musicDir);
    expect(scan.ok, JSON.stringify(scan)).toBe(true);
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });

    // The Loved screen starts empty.
    await run.page.getByRole("button", { name: /^Loved/ }).click();
    await run.page.waitForSelector(".stage-empty .es-title", { timeout: 15_000 });
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("Nothing loved yet");

    // Love the first track from the library row menu.
    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row", { timeout: 15_000 });
    await run.page.getByRole("button", { name: "Actions for Loved Track 1" }).click();
    await run.page.getByRole("menuitem", { name: "Add to Loved" }).click();
    await run.page.keyboard.press("Escape");

    // Rail count follows the persisted stats.
    await expect
      .poll(
        async () =>
          (await run.page.locator(".rail .nav-item", { hasText: "Loved" }).locator(".count").innerText()).trim(),
        { timeout: 10_000 },
      )
      .toBe("1");

    await run.page.getByRole("button", { name: /^Loved/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 15_000 });
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Loved Track 1");
    await run.page.screenshot({ path: join(SCREENS_DIR, "loved.png") });

    // The menu now offers the inverse action, and using it empties the list.
    await run.page.getByRole("button", { name: "Actions for Loved Track 1" }).click();
    await run.page.getByRole("menuitem", { name: "Remove from Loved" }).click();
    // Dismiss the menu with a click (Escape would leave the Loved view via the global handler).
    await run.page.locator(".page-head .page-title").click();
    await run.page.waitForSelector(".stage-empty .es-title", { timeout: 15_000 });
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("Nothing loved yet");

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
