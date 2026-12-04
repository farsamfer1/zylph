import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * Trust path: the index is derived data. A corrupt index file
 * must not stop the app from launching — it is moved aside, a fresh one is created, and the
 * user is told what happened. Then the other half: a folder that has gone missing is called
 * out instead of being scanned silently into oblivion.
 */

function makeTrack(dir: string, title: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=320:duration=2",
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", `title=${title}`,
    "-metadata", "artist=Recovery Artist",
    "-metadata", "album=Recovery Album",
    join(dir, `${title}.mp3`),
  ]);
}

test("a corrupt index is rebuilt, reported, and a missing folder is called out", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-recovery-e2e-"));
  const userDataDir = join(root, "userdata");
  const musicDir = join(root, "music");
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(join(userDataDir, "zylph.db"), "definitely not a sqlite database file");
  makeTrack(musicDir, "Recovered Track");

  const run = await launchZylph({ userDataDir });
  try {
    // The app launches on a fresh index rather than dying on the corrupt one.
    await run.page.waitForSelector(".win", { timeout: 30_000 });

    await run.page.getByRole("button", { name: /^Folders/ }).click();
    const notice = run.page.locator(".set-recovery");
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText("could not be read and was moved aside");
    await run.page.screenshot({ path: join(SCREENS_DIR, "index-recovery.png") });

    // The fresh index is fully usable: add a folder and scan it through the real IPC.
    const scanned = await run.page.evaluate(async (dir: string) => {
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
    expect(scanned.ok, JSON.stringify(scanned)).toBe(true);

    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Recovered Track");

    // Remove the folder from disk: Folders must say it is unavailable, not pretend it is fine.
    rmSync(musicDir, { recursive: true, force: true });
    await run.page.getByRole("button", { name: /^Folders/ }).click();
    await expect(run.page.locator(".set-root-missing").first()).toHaveText("folder unavailable", {
      timeout: 15_000,
    });

    expectHealthy(run);
  } finally {
    await run.close();
  }

  // The original bytes were kept, not deleted.
  const quarantined = readdirSync(userDataDir).filter((name) => /^zylph\.db\.corrupt-\d+$/.test(name));
  expect(quarantined, "quarantined index file").toHaveLength(1);
  expect(existsSync(join(userDataDir, quarantined[0] as string))).toBe(true);
  rmSync(root, { recursive: true, force: true });
});
