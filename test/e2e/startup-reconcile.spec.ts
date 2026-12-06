import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Launch-time reconciliation: a file deleted while the app was closed must become missing
 * without the user pressing Rescan. The launch helper disables this scan by default; this spec
 * opts in.
 */

const bridgeStats = async (page: import("@playwright/test").Page) =>
  page.evaluate(async () => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const result = await bridge.library.getStats();
    if (!result.ok) throw new Error(result.error);
    return result.value;
  });

function encode(file: string, title: string): void {
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=2",
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", `title=${title}`,
    "-metadata", "artist=Startup Artist",
    "-metadata", "album=Reconcile Album",
    file,
  ]);
}

test("a launch-time reconcile scan notices files deleted while closed", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-startup-home-"));
  const root = mkdtempSync(join(tmpdir(), "zylph-startup-music-"));
  const musicDir = join(root, "music");
  mkdirSync(musicDir, { recursive: true });
  encode(join(musicDir, "01.mp3"), "One");
  encode(join(musicDir, "02.mp3"), "Two");
  encode(join(musicDir, "03.mp3"), "Three");

  const first = await launchZylph({ sandboxHome });
  try {
    await first.page.evaluate(
      async (dir: string) => {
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
      musicDir,
    );
    await expect(first.page.locator(".rows-inner .row")).toHaveCount(3, { timeout: 20_000 });
  } finally {
    await first.close();
  }

  rmSync(join(musicDir, "02.mp3"));

  const second = await launchZylph({ sandboxHome, startupScan: true });
  try {
    await expect
      .poll(async () => (await bridgeStats(second.page)).missingCount, { timeout: 30_000 })
      .toBe(1);
    await expect.poll(async () => (await bridgeStats(second.page)).trackCount, { timeout: 20_000 }).toBe(2);
    await expect(second.page.locator(".rows-inner .row")).toHaveCount(2, { timeout: 20_000 });
    expectHealthy(second);
  } finally {
    await second.close();
    rmSync(sandboxHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
