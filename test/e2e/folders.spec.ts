import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import {
  BRIDGE_LOG,
  SCREENS_DIR,
  WINDOW,
  capture,
  expectHealthy,
  expectScreenshotMatchesViewport,
  launchZylph,
  settle,
  setWindowContentSize,
  viewMetrics,
  waitForLog,
} from "./helpers";

/**
 * M6 settings surface proof.
 *
 * A real folder of real MP3s is indexed through the real IPC surface, then everything the
 * screen claims is checked against that fixture: the folder row and its live track count,
 * the library figures, the last-scan summary, and the About version from `app.info()`.
 *
 * The destructive path is the point: "Remove" is two-step, and confirming it must delete the
 * root *and its index rows* while leaving every file on disk exactly where it was. The spec
 * asserts the files after the removal, so a future change that starts deleting media fails here.
 */

const TRACKS = 6;

/** Deterministic tagged MP3s with one embedded cover, via ffmpeg (same recipe as library.spec). */
function makeFixtureLibrary(dir: string, cover: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "gradients=s=320x320:c0=0xE3A45C:c1=0x2B2B33:x0=40:y0=40:x1=300:y1=300",
    "-frames:v", "1", cover,
  ]);
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=220:duration=3",
    "-i", cover,
    "-map", "0:a", "-map", "1:v",
    "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
    "-id3v2_version", "3",
    "-metadata", "title=Room Tone",
    "-metadata", "artist=Nils Frahm",
    "-metadata", "album=All Melody",
    "-metadata", "track=1",
    "-metadata", "date=2018",
    "-metadata:s:v", "title=Album cover",
    "-metadata:s:v", "comment=Cover (front)",
    join(dir, "track-01.mp3"),
  ]);
  for (let index = 2; index <= TRACKS; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${220 + index * 20}:duration=3`,
      "-i", cover,
      "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-id3v2_version", "3",
      "-metadata", `title=Track ${String(index).padStart(2, "0")}`,
      "-metadata", "artist=Nils Frahm",
      "-metadata", "album=All Melody",
      "-metadata", `track=${index}`,
      "-metadata", "date=2018",
      "-metadata:s:v", "title=Album cover",
      "-metadata:s:v", "comment=Cover (front)",
      join(dir, `track-${String(index).padStart(2, "0")}.mp3`),
    ]);
  }
}

test.describe("folders", () => {
  test("manages folders, shows real library numbers, and never touches files on removal", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-settings-"));
    const musicDir = join(fixtureRoot, "music");
    makeFixtureLibrary(musicDir, join(fixtureRoot, "cover.jpg"));
    mkdirSync(SCREENS_DIR, { recursive: true });

    const run = await launchZylph();
    try {
      await waitForLog(run, BRIDGE_LOG);

      // Same calls the UI makes: add the picked folder, scan it, read the result back.
      const seeded = await run.page.evaluate(async (rootPath: string) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const added = await bridge.roots.add({ path: rootPath });
        if (!added.ok) return { ok: false as const, error: `roots.add: ${added.error}` };

        const started = await bridge.scan.start({ full: true });
        if (!started.ok) return { ok: false as const, error: `scan.start: ${started.error}` };

        const deadline = Date.now() + 40_000;
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (!status.ok) return { ok: false as const, error: `scan.getStatus: ${status.error}` };
          if (status.value.state === "idle" && status.value.lastSummary) {
            const [stats, roots, info] = await Promise.all([
              bridge.library.getStats(),
              bridge.roots.list(),
              bridge.app.info(),
            ]);
            if (!stats.ok) return { ok: false as const, error: `getStats: ${stats.error}` };
            if (!roots.ok) return { ok: false as const, error: `roots.list: ${roots.error}` };
            if (!info.ok) return { ok: false as const, error: `app.info: ${info.error}` };
            return {
              ok: true as const,
              seed: {
                summary: status.value.lastSummary,
                stats: stats.value,
                roots: roots.value,
                info: info.value,
              },
            };
          }
          if (Date.now() > deadline) {
            return { ok: false as const, error: "scan did not finish within 40s" };
          }
        }
      }, musicDir);

      expect(seeded.ok, JSON.stringify(seeded)).toBe(true);
      if (!seeded.ok) throw new Error(seeded.error);
      const { summary, stats, roots } = seeded.seed;
      expect(stats.trackCount, "indexed tracks").toBe(TRACKS);
      expect(roots, "one scan root").toHaveLength(1);

      // The store hydrates from the scan's `done` event; wait for the table before navigating.
      await run.page.waitForSelector(".table .row .t-title", { timeout: 20_000 });

      // Rail wiring: folder management is its own screen called Folders, not buried in Settings.
      const foldersButton = run.page.getByRole("button", { name: /^Folders/ });
      await expect(foldersButton).toBeVisible({ timeout: 10_000 });
      await foldersButton.click();
      await run.page.waitForSelector(".settings", { timeout: 15_000 });
      await expect(foldersButton).toHaveAttribute("aria-current", "page");

      // 1. Folders: the real path, its live track count, and both actions.
      await expect(run.page.getByRole("heading", { name: "Folders", level: 1 })).toBeVisible();
      const rootRow = run.page.locator(".set-root");
      await expect(rootRow).toHaveCount(1);
      await expect(rootRow.locator(".set-root-path")).toContainText(basename(musicDir));
      await expect(rootRow.locator(".set-root-meta")).toContainText(`${TRACKS} tracks`);
      await expect(run.page.getByRole("button", { name: "Rescan", exact: true })).toBeVisible();
      await expect(run.page.getByRole("button", { name: "Remove", exact: true })).toBeVisible();

      // 2. Scan: the last-scan summary is the fixture's real result, not a placeholder.
      const scanSection = run.page.locator(".set-scan-section");
      await expect(scanSection).toContainText("Last scan");
      await expect(scanSection.locator(".set-figures").first()).toContainText(
        `${summary.tracksAdded} added`,
      );
      await expect(scanSection).toContainText(`${summary.filesTotal} files`);

      // 3. Library: figures come from ipc.stats(), are mono, and match the index.
      const stat = async (selector: string): Promise<string> =>
        (await run.page.locator(selector).innerText()).trim();
      expect(await stat(".set-stat-tracks")).toBe(String(stats.trackCount));
      expect(await stat(".set-stat-albums")).toBe(String(stats.albumCount));
      expect(await stat(".set-stat-artists")).toBe(String(stats.artistCount));
      expect(await stat(".set-stat-missing")).toBe(String(stats.missingCount));
      expect(await stat(".set-stat-duration")).toMatch(/^\d+ (min|h|d)\b/);
      const monoFamily = await run.page
        .locator(".set-stat-tracks")
        .evaluate((element) => getComputedStyle(element).fontFamily.toLowerCase());
      expect(monoFamily, "library figures must use the mono family").toContain("plex mono");
      await expect(run.page.getByRole("heading", { name: "Library" })).toBeVisible();

      expectHealthy(run);

      // Capture at the reference geometry: 1280x800 at 2x = 2560x1600.
      const pinned = await setWindowContentSize(run, WINDOW.width, WINDOW.height);
      expect(pinned.width).toBe(WINDOW.width);
      expect(pinned.height).toBe(WINDOW.height);
      await run.page.locator(".settings").evaluate((element) => element.scrollTo(0, 0));
      await settle(run.page);
      const metrics = await viewMetrics(run.page);
      expect(metrics.dpr, "design screenshots must be 2x").toBe(2);
      const shot = await capture(run.page, join(SCREENS_DIR, "folders.png"));
      expectScreenshotMatchesViewport(shot, metrics);
      expect(shot.width).toBe(WINDOW.width * 2);
      expect(shot.height).toBe(WINDOW.height * 2);
      console.log(`[zylph-e2e] folders: ${shot.file} (${shot.width}x${shot.height}, ${shot.bytes} bytes)`);

      // Per-root "Rescan" is a full scan through scan.start({rootIds, full:true}) so deletions
      // while the app was closed are pruned, not just unchanged files stamped.
      await run.page.getByRole("button", { name: "Rescan", exact: true }).click();
      await expect(scanSection.locator(".set-figures").first()).toContainText("0 added", {
        timeout: 20_000,
      });
      await expect(scanSection).toContainText("Last scan");

      // Removal is two-step and keyboard-operable: one click only opens the confirmation.
      const removeButton = run.page.getByRole("button", { name: "Remove", exact: true });
      const confirm = run.page.locator(".set-confirm");
      const rootsOnDisk = async (): Promise<number> =>
        run.page.evaluate(async () => {
          const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
          const listed = await bridge.roots.list();
          return listed.ok ? listed.value.length : -1;
        });

      await removeButton.click();
      await expect(confirm).toBeVisible();
      await expect(confirm).toContainText("Files on disk are not touched");
      // The single click must not have removed anything: root, index and files all intact.
      await expect(rootRow).toHaveCount(1);
      expect(await rootsOnDisk(), "roots after the first click").toBe(1);
      expect(await stat(".set-stat-tracks"), "index tracks after the first click").toBe(
        String(stats.trackCount),
      );
      expect(readdirSync(musicDir).filter((name) => name.endsWith(".mp3")), "files after first click")
        .toHaveLength(TRACKS);

      // The safe action holds focus, and Escape closes the confirmation without any change.
      await expect(run.page.getByRole("button", { name: "Keep", exact: true })).toBeFocused();
      await run.page.keyboard.press("Escape");
      await expect(confirm).toHaveCount(0);
      await expect(rootRow).toHaveCount(1);
      await expect(run.page.locator(".settings"), "Escape must not leave Folders").toBeVisible();
      expect(await rootsOnDisk(), "roots after Escape").toBe(1);

      // Keyboard only: focus Remove, Enter opens the confirmation, then confirm.
      await removeButton.focus();
      await run.page.keyboard.press("Enter");
      await expect(confirm).toBeVisible();
      await expect(run.page.getByRole("button", { name: "Keep", exact: true })).toBeFocused();
      const danger = await run.page
        .getByRole("button", { name: "Remove folder", exact: true })
        .evaluate((element) => getComputedStyle(element).color);
      expect(danger, "the confirming action is the app's danger tone").toBe("rgb(217, 97, 90)");
      await run.page.getByRole("button", { name: "Remove folder", exact: true }).click();

      await expect(run.page.locator(".set-root")).toHaveCount(0, { timeout: 15_000 });
      await expect(run.page.getByRole("button", { name: "Add folder…" })).toBeVisible();
      expect(await stat(".set-stat-tracks"), "index tracks after removal").toBe("0");
      const after = await run.page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const [roots, stats] = await Promise.all([bridge.roots.list(), bridge.library.getStats()]);
        return {
          roots: roots.ok ? roots.value.length : -1,
          tracks: stats.ok ? stats.value.trackCount : -1,
        };
      });
      expect(after.roots, "scan roots after removal").toBe(0);
      expect(after.tracks, "indexed tracks after removal").toBe(0);

      // The files themselves are untouched — the whole point of "removes from the library".
      expect(existsSync(musicDir), "the music folder still exists").toBe(true);
      const mediaOnDisk = readdirSync(musicDir).filter((name) => name.endsWith(".mp3"));
      expect(mediaOnDisk, "media files still on disk").toHaveLength(TRACKS);

      expectHealthy(run);
    } finally {
      await run.close();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
