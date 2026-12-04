import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Library features: the drop-to-add overlay, folder watching (a file added while the
 * app is open appears without pressing Rescan) and relinking a moved folder (missing rows are
 * repointed, playlists/history untouched).
 */

const bridgeStats = async (page: import("@playwright/test").Page) =>
  page.evaluate(async () => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const result = await bridge.library.getStats();
    if (!result.ok) throw new Error(result.error);
    return result.value;
  });

function encode(file: string, title: string, seconds = 3): void {
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=320:duration=${seconds}`,
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", `title=${title}`,
    "-metadata", "artist=Round Seven",
    "-metadata", "album=Watched Album",
    file,
  ]);
}

test("library: drop overlay, folder watching, relink", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-r7-lib-"));
  const musicDir = join(root, "music");
  const movedDir = join(root, "moved");
  mkdirSync(musicDir, { recursive: true });
  mkdirSync(movedDir, { recursive: true });
  encode(join(musicDir, "01-kite.mp3"), "Kite");
  encode(join(musicDir, "02-bravo.mp3"), "Bravo");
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
    await expect(page.locator(".rows-inner .row")).toHaveCount(2, { timeout: 20_000 });

    // ---- drop overlay shows for a file drag and never blocks the pointer -----------------
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["x"], "dropped.mp3", { type: "audio/mpeg" }));
      window.dispatchEvent(new DragEvent("dragenter", { dataTransfer: transfer, bubbles: true }));
    });
    const callout = page.locator(".drag-callout");
    await expect(callout).toBeVisible();
    await expect(callout).toContainText("Drop to add to your library");
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["x"], "dropped.mp3", { type: "audio/mpeg" }));
      window.dispatchEvent(new DragEvent("dragleave", { dataTransfer: transfer, bubbles: true }));
    });
    await expect(callout).toHaveCount(0);

    // ---- folder watching: a new file inside the watched root is indexed automatically ---
    encode(join(musicDir, "03-charlie.mp3"), "Charlie");
    await expect
      .poll(async () => (await bridgeStats(page)).trackCount, { timeout: 30_000 })
      .toBe(3);
    await expect(page.locator(".rows-inner .row")).toHaveCount(3, { timeout: 20_000 });

    // ---- relink: move the files away, wait for the watcher to flag them missing, then ---
    // ---- point Zylph at the new folder through the (stubbed) native dialog.    ----------
    renameSync(join(musicDir, "01-kite.mp3"), join(movedDir, "01-kite.mp3"));
    renameSync(join(musicDir, "02-bravo.mp3"), join(movedDir, "02-bravo.mp3"));
    await expect
      .poll(async () => (await bridgeStats(page)).missingCount, { timeout: 30_000 })
      .toBeGreaterThanOrEqual(2);

    await run.app.evaluate(({ dialog }, dir) => {
      // The only native dialog in this flow is the relink folder picker.
      (dialog as unknown as { showOpenDialog: unknown }).showOpenDialog = async () => ({
        canceled: false,
        filePaths: [dir],
      });
    }, movedDir);

    await page.locator(".rail .nav-item", { hasText: "Folders" }).click();
    await expect(page.getByRole("heading", { name: "Folders", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "Relink missing files…" }).click();
    await expect(page.locator(".set-relink-note")).toContainText(/Relinked 2 tracks/, {
      timeout: 20_000,
    });
    await expect
      .poll(async () => (await bridgeStats(page)).missingCount, { timeout: 20_000 })
      .toBe(0);
    await expect.poll(async () => (await bridgeStats(page)).trackCount, { timeout: 20_000 }).toBe(3);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
