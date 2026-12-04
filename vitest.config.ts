import { defineConfig } from "vitest/config";

/**
 * Unit and integration tests.
 *
 * Deliberately plain Node: no Electron, no DOM, no jsdom. The architecture makes the
 * testable units pure (shared/**, db/fts, audio/scheduler, audio/gainStage, protocol/range),
 * so a test that needs `electron` or `window` is a design smell, not a missing environment.
 *
 * Scope is `test/unit/**` only — `test/e2e/**` is Playwright's (playwright.config.ts) and
 * must never be collected by Vitest. `test/fixtures/**` holds generators, not tests.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/unit/**/*.test.ts"],
    exclude: ["**/node_modules/**", "out/**", "release/**", "artifacts/**", "test/e2e/**"],
    // Native modules (better-sqlite3 / node:sqlite) are happier in child processes than
    // in worker threads, and integration tests spawn workers/processes themselves.
    pool: "forks",
    clearMocks: true,
    restoreMocks: true,
    // DB/scan integration tests on a slow disk are allowed to be slow; unit tests stay fast.
    testTimeout: 20_000,
    hookTimeout: 20_000,
    reporters: ["default"],
  },
});
