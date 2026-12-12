import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/** Queue panel: "Now" row with a confirm-guarded removal, and Clear queue. */

function makeLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [index, title] of ["Alpha", "Bravo", "Charlie"].entries()) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", "sine=frequency=300:duration=20",
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`,
      "-metadata", "artist=Queue Artist",
      "-metadata", "album=Queue Album",
      "-metadata", `track=${index + 1}`,
      join(dir, `0${index + 1}.mp3`),
    ]);
  }
}

test("queue panel: remove the playing track and clear the queue", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-r7-queue-"));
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
    await page.locator(".rows-inner .row").first().click();
    await expect(page.locator(".player .np-title")).toHaveText("Alpha", { timeout: 15_000 });

    // Queue badge counts the two upcoming tracks.
    await expect(page.locator(".queue-badge")).toHaveText("2");
    await page.locator(".player .icon-btn[aria-label^='Open queue']").click();
    const overlay = page.locator(".np-overlay");
    await expect(overlay).toBeVisible({ timeout: 10_000 });

    // Remove the playing track: two-step confirm, audio keeps running, queue shrinks.
    await overlay.locator(".np-queue-now").getByRole("button").click();
    const confirm = overlay.locator(".np-queue-confirm");
    await expect(confirm).toContainText("audio stops");
    // Keeping the track closes the confirmation; focus must return to the queue panel,
    // not fall to <body> when the focused Keep button unmounts.
    await confirm.getByRole("button", { name: "Keep", exact: true }).click();
    await expect(confirm).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? ""))
      .toBe("Up next queue");
    await expect(page.locator(".player .np-title")).toHaveText("Alpha");

    await overlay.locator(".np-queue-now").getByRole("button").click();
    await expect(confirm).toContainText("audio stops");
    await confirm.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(overlay.locator(".np-queue-now")).toHaveCount(0);
    await expect(page.locator(".player .np-title")).toHaveText("Nothing playing");
    // The rest of the queue is still there, so both remaining tracks count as up next.
    await expect(page.locator(".queue-badge")).toHaveText("2");

    // Clear: confirm, then nothing is queued and the player goes back to idle.
    await overlay.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(overlay.locator(".np-queue-confirm")).toContainText("Playback stops");
    await overlay.getByRole("button", { name: "Clear queue", exact: true }).click();
    await expect(overlay.locator(".np-queue-now")).toHaveCount(0);
    await expect(page.locator(".player .np-title")).toHaveText("Nothing playing");
    await expect(page.locator(".queue-badge")).toHaveCount(0);
    await expect(overlay.locator(".np-empty")).toContainText("Nothing queued");

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
