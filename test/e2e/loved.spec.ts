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
