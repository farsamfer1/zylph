import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createBenchLibrary } from "./bench-fixture";
import { ARTIFACTS_DIR, SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * The UI half of the §8 budget: a real 10,000-track index (built offline from the canonical
 * schema, so the shapes are exactly what the scanner writes), then first rows, real scrolling
 * with frame deltas sampled through requestAnimationFrame, and end-to-end search latency.
 *
 * The numbers are an upper bound: xvfb runs Chromium with software rasterisation and no GPU.
 * The point is to catch regressions and to prove the list is virtualised, not to claim a
 * desktop frame time.
 */

const TRACKS = 10_000;

test("10k library: first paint, scroll frames and search latency stay inside the budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-bench-"));
  const userDataDir = join(root, "userdata");
  const bench = createBenchLibrary(userDataDir, TRACKS);
  expect(bench.trackCount).toBe(TRACKS);

  const started = Date.now();
  const run = await launchZylph({ userDataDir });
  try {
    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 45_000 });
    const firstRowsMs = Date.now() - started;
    await expect(run.page.locator(".page-meta").first()).toContainText("10,000");

    // Virtualisation: only the visible window exists in the DOM.
    const renderedRows = await run.page.locator(".rows-inner .row").count();
    expect(renderedRows, "virtualised row count").toBeLessThan(120);

    await run.page.screenshot({ path: join(SCREENS_DIR, "bench-10k.png") });

    // Scroll 150 steps and sample frame deltas the way the compositor sees them.
    const frameStats = await run.page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(".rows-scroll");
      if (scroller === null) return { frames: 0, p50: 0, p95: 0, max: 0 };
      const deltas: number[] = [];
      let last = performance.now();
      let stop = false;
      const sample = (time: number): void => {
        deltas.push(time - last);
        last = time;
        if (!stop) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
      for (let step = 0; step < 150; step += 1) {
        scroller.scrollTop += 160;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      stop = true;
      const sorted = [...deltas].sort((a, b) => a - b);
      return {
        frames: sorted.length,
        p50: Math.round(sorted[Math.floor(sorted.length * 0.5)] ?? 0),
        p95: Math.round(sorted[Math.floor(sorted.length * 0.95)] ?? 0),
        max: Math.round(sorted.at(-1) ?? 0),
      };
    });

    // End-to-end search latency through the real UI (FTS + render).
    const searchStarted = Date.now();
    await run.page.keyboard.press("Control+k");
    await run.page.keyboard.type("Bench Track 012");
    await run.page.waitForSelector(".search-results .result-row", { timeout: 15_000 });
    const searchMs = Date.now() - searchStarted;
    const results = await run.page.locator(".search-results .result-row").count();

    const report = {
      measuredAt: new Date().toISOString(),
      environment: "xvfb, software rasterisation, 10k offline-built index",
      tracks: TRACKS,
      firstRowsMs,
      renderedRows,
      scroll: frameStats,
      searchMs,
      searchResults: results,
      budgets: { scrollP95Ms: 16.7, searchMs: 400, firstRowsMs: 1500 },
    };
    mkdirSync(ARTIFACTS_DIR, { recursive: true });
    writeFileSync(join(ARTIFACTS_DIR, "ui-perf-report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      `[ui-perf] 10k: first rows ${firstRowsMs} ms · scroll p50 ${frameStats.p50} ms p95 ${frameStats.p95} ms ` +
        `(max ${frameStats.max}) · search ${searchMs} ms (${results} results) · ${renderedRows} rows in DOM`,
    );

    // Ceilings for a software-rendered container; regressions still trip them.
    expect(firstRowsMs, "first rows").toBeLessThan(6_000);
    expect(frameStats.p95, "scroll frame p95").toBeLessThan(80);
    expect(searchMs, "search latency").toBeLessThan(1_500);
    expect(results, "search results").toBeGreaterThan(0);

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
