import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * "Add files" (Folders → Add files…): a loose file becomes its own index entry instead of
 * requiring its whole folder. The scanner must treat a file root as a one-file walk, and the
 * Folders screen must show it as a file rather than a folder.
 */

function makeFile(dir: string, name: string, title: string, frequency: number): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=20`,
    "-c:a", "libmp3lame", "-q:a", "6", "-id3v2_version", "3",
    "-metadata", `title=${title}`,
    "-metadata", "artist=Loose Artist",
    "-metadata", "album=Loose Album",
    path,
  ]);
  return path;
}

test("loose files index individually and show as file roots", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-add-files-"));
  const first = makeFile(join(root, "downloads"), "a.mp3", "Loose A", 300);
  const second = makeFile(join(root, "downloads"), "b.mp3", "Loose B", 420);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const result = await run.page.evaluate(async (paths: string[]) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      for (const path of paths) {
        const added = await bridge.roots.add({ path });
        if (!added.ok) return { ok: false as const, error: added.error };
      }
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
          return { ok: true as const, summary: status.value.lastSummary };
        }
      }
      return { ok: false as const, error: "scan timeout" };
    }, [first, second]);
    expect(result.ok, JSON.stringify(result)).toBe(true);

    await run.page.getByRole("button", { name: /^All tracks/ }).click();
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    const titles = await run.page.locator(".rows-inner .row .t-title").allInnerTexts();
    expect(titles.sort()).toEqual(["Loose A", "Loose B"]);

    // Folders: two file roots, each marked as a file, both named by their file.
    await run.page.getByRole("button", { name: /^Folders/ }).click();
    await run.page.waitForSelector(".set-root", { timeout: 15_000 });
    await expect(run.page.locator(".set-root")).toHaveCount(2);
    await expect(run.page.locator(".set-root-file")).toHaveCount(2);
    await expect(run.page.getByRole("button", { name: "Add files…" })).toBeVisible();
    await expect(run.page.locator(".set-root-path", { hasText: "a.mp3" })).toBeVisible();
    await expect(run.page.locator(".set-root-path", { hasText: "b.mp3" })).toBeVisible();

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
