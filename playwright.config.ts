import { defineConfig } from "@playwright/test";

/**
 * Zylph end-to-end harness — Playwright driving the real built Electron app.
 *
 * Run it (there is no display and no audio device in the agent sandbox):
 *
 *   xvfb-run -a npx playwright test
 *
 * Playwright's Electron support launches the app's own Chromium with remote debugging;
 * no browser download (`playwright install`) is needed or wanted.
 *
 * Preconditions handled by `global-setup.ts`: `npx electron-vite build` is (re)run so the
 * specs always exercise the current `src/**`, not a stale `out/`. Set
 * `ZYLP_E2E_SKIP_BUILD=1` to reuse an existing build.
 *
 * Artifacts (gitignored):
 *   artifacts/boot.png              boot smoke screenshot
 *   artifacts/screens/<name>.png    deterministic UI screenshots
 *   artifacts/test-results/         traces/screenshots for failures
 */
export default defineConfig({
  testDir: "./test/e2e",
  outputDir: "./artifacts/test-results",
  globalSetup: "./test/e2e/global-setup.ts",

  // One Electron app at a time: the specs share a build tree and screenshots are stateful.
  fullyParallel: false,
  workers: 1,
  // One retry: this container has no audio device, and Chromium occasionally fails to start
  // playback on the Nth launch of a long suite. Flaky runs are reported as "flaky", never as
  // passing, so a real regression still fails twice.
  retries: 1,
  forbidOnly: !!process.env.CI,

  // Electron cold start + build in global setup + a few screenshots.
  timeout: 90_000,
  expect: { timeout: 15_000 },

  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
  },
});
