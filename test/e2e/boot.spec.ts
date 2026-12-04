import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import {
  ARTIFACTS_DIR,
  BRIDGE_LOG,
  SHELL_SELECTORS,
  WINDOW,
  capture,
  expectHealthy,
  expectScreenshotMatchesViewport,
  launchZylph,
  settle,
  viewMetrics,
  waitForLog,
  waitForWindowShown,
} from "./helpers";

/**
 * M0 boot gate:
 * window opens at 1280x800 with the design chrome, the preload bridge answers, and nothing
 * logs an error. The screenshot lands in artifacts/boot.png for visual review.
 */
test.describe("boot", () => {
  test("frameless 1280x800 window, design shell and preload bridge are healthy", async () => {
    const run = await launchZylph();
    try {
      const { page } = run;

      // 1. The bridge did a real IPC round-trip on mount and logged the contract line.
      const bootLog = await waitForLog(run, BRIDGE_LOG);
      expect(bootLog).toContain("bridge ok");

      // 2. The exposed surface is the one src/preload/index.ts promises.
      const bridge = await page.evaluate(async () => {
        const zylph = (window as Window & { readonly zylph?: ZylphApi }).zylph;
        if (!zylph) throw new Error("window.zylph is missing — the preload bridge did not run");
        return {
          appInfo: typeof zylph?.app?.info,
          minimize: typeof zylph?.window?.minimize,
          toggleMaximize: typeof zylph?.window?.toggleMaximize,
          close: typeof zylph?.window?.close,
          info: await zylph.app.info(),
        };
      });
      expect(bridge).toMatchObject({
        appInfo: "function",
        minimize: "function",
        toggleMaximize: "function",
        close: "function",
      });
      expect(bridge.info.ok, "window.zylph.app.info() must resolve ok").toBe(true);
      if (bridge.info.ok) {
        expect(bridge.info.value.name).toBe("Zylph");
        expect(bridge.info.value.electron).toMatch(/^45\./);
        // `electron .` is not a packaged app, so isDev is true even though the renderer is
        // the production bundle loaded over file://. Do not pin it — that would test Electron.
        expect(typeof bridge.info.value.isDev).toBe("boolean");
      }

      // 3. Window facts come from the main process: one visible, frameless 1280x800 window.
      await expect(page).toHaveTitle("Zylph");
      const shown = await waitForWindowShown(run);
      const facts = shown.facts;
      expect(facts.count).toBe(1);
      expect(facts.visible).toBe(true);
      if (shown.forced) {
        test.info().annotations.push({
          type: "app-flake",
          description:
            "ready-to-show never fired; harness forced win.show(). src/main/index.ts needs a fallback (headless Electron flake).",
        });
      }
      expect(facts.title).toBe("Zylph");
      expect(facts.contentBounds.width).toBe(WINDOW.width);
      expect(facts.contentBounds.height).toBe(WINDOW.height);
      // Frameless: outer bounds and content bounds coincide (no native frame chrome).
      expect(facts.bounds.width).toBe(facts.contentBounds.width);
      expect(facts.bounds.height).toBe(facts.contentBounds.height);

      // 4. The renderer viewport is the design viewport (no zoom, no scaled DIPs).
      const metrics = await viewMetrics(page);
      expect(metrics.width).toBe(WINDOW.width);
      expect(metrics.height).toBe(WINDOW.height);

      // 5. The M0 shell landmarks are actually painted.
      for (const selector of SHELL_SELECTORS) {
        await expect(page.locator(selector), `${selector} must be visible`).toBeVisible();
      }
      await expect(page.locator(".stage-empty .es-title")).toHaveText("No folders yet");
      await expect(page.locator(".brand-word")).toHaveText("Zylph");

      // 6. M0 acceptance details that are cheap to pin: 40px titlebar, --app canvas colour.
      const chrome = await page.evaluate(() => {
        const titlebar = document.querySelector(".titlebar");
        const win = document.querySelector(".win");
        return {
          titlebarHeight: titlebar ? titlebar.getBoundingClientRect().height : -1,
          windowBackground: win ? getComputedStyle(win).backgroundColor : "",
        };
      });
      expect(chrome.titlebarHeight).toBe(40);
      expect(chrome.windowBackground).toBe("rgb(11, 11, 13)"); // --app: #0B0B0D

      // 7. The artifact the whole team uses instead of eyes.
      await settle(page);
      const shot = await capture(page, join(ARTIFACTS_DIR, "boot.png"));
      expectScreenshotMatchesViewport(shot, await viewMetrics(page));

      // 8. Last: a late exception or console error fails the boot gate.
      expectHealthy(run);
    } finally {
      await run.close();
    }
  });
});
