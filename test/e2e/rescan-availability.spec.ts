import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * "Rescan everything" must not treat an unavailable root as an empty folder: that would mark
 * its whole library missing. Available roots are scanned, unavailable ones are reported and
 * left alone, and the per-folder Rescan button is disabled while its folder is unreachable.
 */

async function addRootAndScan(page: import("@playwright/test").Page, path: string): Promise<void> {
  await page.evaluate(async (rootPath: string) => {
    const api = (window as unknown as { zylph: ZylphApi }).zylph;
    const added = await api.roots.add({ path: rootPath });
    if (!added.ok) throw new Error(added.error);
    const started = await api.scan.start({ full: true });
    if (!started.ok) throw new Error(started.error);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const status = await api.scan.getStatus();
      if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
    }
    throw new Error("scan did not finish");
  }, path);
}

test("Rescan skips unavailable roots and reports them", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "zylph-rescan-"));
  const available = join(workspace, "available");
  const unavailable = join(workspace, "missing-drive");
  mkdirSync(available, { recursive: true });

  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await addRootAndScan(page, available);
    await page.evaluate(async (rootPath: string) => {
      const api = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await api.roots.add({ path: rootPath });
      if (!added.ok) throw new Error(added.error);
    }, unavailable);

    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
    await page.getByRole("button", { name: "Rescan", exact: true }).click();
    await expect(page.locator(".page-notice")).toContainText(/1 unavailable folder was skipped/i, {
      timeout: 20_000,
    });
    // The scan really excluded the unavailable root, instead of pruning it to zero files.
    await expect
      .poll(async () => {
        const status = await page.evaluate(async () => {
          const api = (window as unknown as { zylph: ZylphApi }).zylph;
          const result = await api.scan.getStatus();
          return result.ok ? result.value : null;
        });
        return status?.state === "idle" ? status.rootIds.length : -1;
      }, { timeout: 20_000 })
      .toBe(1);

    // Folders marks it unavailable and disables its per-root Rescan.
    await page.locator(".rail .nav-item", { hasText: "Folders" }).click();
    const row = page.locator(".set-root", { hasText: "missing-drive" });
    await expect(row.getByText("folder unavailable")).toBeVisible();
    await expect(row.getByRole("button", { name: "Rescan" })).toBeDisabled();

    // With only the unavailable root left, Rescan explains instead of starting an empty scan.
    await page.evaluate(async () => {
      const api = (window as unknown as { zylph: ZylphApi }).zylph;
      const roots = await api.roots.list();
      if (!roots.ok) throw new Error(roots.error);
      for (const root of roots.value.filter((entry) => !entry.path.endsWith("missing-drive"))) {
        const removed = await api.roots.remove({ id: root.id });
        if (!removed.ok) throw new Error(removed.error);
      }
    });
    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
    await page.getByRole("button", { name: "Rescan", exact: true }).click();
    await expect(page.locator(".page-notice")).toContainText(/No folders are available/i, {
      timeout: 10_000,
    });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
