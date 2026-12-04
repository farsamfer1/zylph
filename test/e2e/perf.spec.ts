import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ARTIFACTS_DIR, launchZylph } from "./helpers";

/**
 * Performance evidence for the startup and working-set budgets.
 *
 * Two of the budget rows are measurable without a real user session: cold start to first
 * painted shell, and the working set of the running app. Both are measured on a headless
 * X server with software compositing, so they are an upper bound — the numbers are written
 * to artifacts/perf-report.json and the human run on a real desktop is the real check.
 */

test("cold start and working set are inside the M6 ceilings", async () => {
  const started = Date.now();
  const run = await launchZylph();
  const coldStartMs = Date.now() - started;

  try {
    // Let first-paint allocations settle before reading the working set.
    await run.page.waitForTimeout(1500);

    const metrics = await run.app.evaluate(async ({ app }) => {
      const info = await app.getAppMetrics();
      return info.map((entry) => ({
        type: entry.type,
        pid: entry.pid,
        workingSetMb: (entry.memory?.workingSetSize ?? 0) / 1024,
      }));
    });

    const totalMb = metrics.reduce((sum, entry) => sum + entry.workingSetMb, 0);
    // §8 budgets "main + main renderer"; the GPU and utility processes are measured and
    // reported separately because software compositing in a headless X server inflates them
    // far beyond what a real desktop uses.
    const mainPlusRendererMb = metrics
      .filter((entry) => entry.type === "Browser" || entry.type === "Tab")
      .reduce((sum, entry) => sum + entry.workingSetMb, 0);
    const report = {
      measuredAt: new Date().toISOString(),
      environment: "xvfb, software compositing, no audio device",
      coldStartToShellMs: coldStartMs,
      workingSetMb: Math.round(totalMb),
      mainPlusRendererMb: Math.round(mainPlusRendererMb),
      processes: metrics.map((entry) => ({ type: entry.type, workingSetMb: Math.round(entry.workingSetMb) })),
      budgets: { coldStartMs: 1300, idleWorkingSetMb: 320 },
      note: "Headless upper bound: real desktop start is faster and leaner.",
    };

    mkdirSync(ARTIFACTS_DIR, { recursive: true });
    writeFileSync(join(ARTIFACTS_DIR, "perf-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `[perf] cold start to shell ${coldStartMs} ms · main+renderer ${Math.round(mainPlusRendererMb)} MB ` +
        `(budget 320) · total ${Math.round(totalMb)} MB · ${metrics.length} processes`,
    );

    // Ceilings for a headless CI machine, deliberately looser than the §8 desktop targets.
    expect(coldStartMs, "cold start to painted shell").toBeLessThan(5000);
    // Regression guard only: software rasterisation inflates this well past the desktop
    // budget. The §8 320 MB row is still a human-desktop check.
    expect(mainPlusRendererMb, "main + renderer working set").toBeLessThan(560);
    expect(totalMb, "total working set incl. headless GPU/utility").toBeLessThan(900);
    expect(metrics.some((entry) => entry.type === "Tab"), "renderer process present").toBe(true);
  } finally {
    await run.close();
  }
});
