import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { BRIDGE_LOG, SCREENS_DIR, expectHealthy, launchZylph, waitForLog } from "./helpers";

/**
 * M1/M3 integration proof: a real folder of real files is indexed through the real IPC
 * surface and the real worker, and the table renders rows from the index.
 *
 * The folder picker (`roots.pickDirectory`) opens a native dialog and cannot run headless,
 * so the test adds the root by path instead — the same call the picker's result triggers.
 */

const ARTIST = "Nils Frahm";
const ALBUM = "All Melody";

/** Deterministic tagged MP3s with embedded cover art, via ffmpeg. */
function makeFixtureLibrary(dir: string, trackCount: number): void {
  mkdirSync(dir, { recursive: true });
  const cover = join(dir, "cover.jpg");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "gradients=s=320x320:c0=0xE3A45C:c1=0x2B2B33:x0=40:y0=40:x1=300:y1=300",
    "-frames:v", "1", cover,
  ]);

  for (let index = 1; index <= trackCount; index += 1) {
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi", "-i", `sine=frequency=${180 + index * 25}:duration=3`,
      "-i", cover,
      "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-id3v2_version", "3",
      "-metadata", `title=Track ${String(index).padStart(2, "0")}`,
      "-metadata", `artist=${ARTIST}`,
      "-metadata", `album=${ALBUM}`,
      "-metadata", `track=${index}`,
      "-metadata", "date=2019",
      "-metadata:s:v", "title=Album cover",
      "-metadata:s:v", "comment=Cover (front)",
      join(dir, `track-${String(index).padStart(2, "0")}.mp3`),
    ]);
  }
}

test.describe("library index", () => {
  test("indexes a folder through IPC and renders rows from the index", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-library-"));
    const musicDir = join(fixtureRoot, "music");
    makeFixtureLibrary(musicDir, 12);
    mkdirSync(SCREENS_DIR, { recursive: true });

    const run = await launchZylph();
    try {
      await waitForLog(run, BRIDGE_LOG);

      const scan = await run.page.evaluate(async (rootPath: string) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const added = await bridge.roots.add({ path: rootPath });
        if (!added.ok) return { ok: false as const, error: `roots.add: ${added.error}` };

        const started = await bridge.scan.start({ full: true });
        if (!started.ok) return { ok: false as const, error: `scan.start: ${started.error}` };

        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
            return { ok: true as const, summary: status.value.lastSummary };
          }
        }
        return { ok: false as const, error: "scan did not finish within 40s" };
      }, musicDir);

      expect(scan.ok, JSON.stringify(scan)).toBe(true);

      // The table refreshes when the scan's `done` progress event arrives.
      await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
      const rowCount = await run.page.locator(".rows-inner .row").count();
      expect(rowCount, "rendered rows").toBeGreaterThan(0);

      const firstTitle = await run.page.locator(".rows-inner .row .t-title").first().innerText();
      expect(firstTitle).toMatch(/^Track \d{2}$/);

      const meta = await run.page.locator(".page-meta").first().innerText();
      expect(meta).toContain("12");

      // Art extraction: the fixture embeds a cover in every file, so the index must carry art ids.
      const art = await run.page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const page = await bridge.library.queryTracks({ offset: 0, limit: 20 });
        if (!page.ok) return { ok: false as const, error: page.error };
        const ids = page.value.items.map((track) => track.artId).filter((id): id is number => id !== null);
        const first = ids[0] ?? null;
        let status: number | string = "no art id";
        if (first !== null) {
          try {
            status = (await fetch(`zylph-media://art/${first}`)).status;
          } catch (error) {
            status = error instanceof Error ? error.message : String(error);
          }
        }
        return { ok: true as const, artIds: ids.length, status };
      });
      expect(art.ok, JSON.stringify(art)).toBe(true);

      // "Show in folder" is wired through the same read-only id contract as media.
      const revealed = await run.page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const page = await bridge.library.queryTracks({ offset: 0, limit: 1 });
        if (!page.ok) return { ok: false as const, error: page.error };
        const id = page.value.items[0]?.id;
        if (id === undefined) return { ok: false as const, error: "no track" };
        const result = await bridge.library.revealTrack({ id });
        return { ok: true as const, result };
      });
      expect(revealed.ok, JSON.stringify(revealed)).toBe(true);
      if (revealed.ok) expect(revealed.result, JSON.stringify(revealed.result)).toMatchObject({ ok: true });
      if (art.ok) {
        expect(art.artIds, "tracks with extracted artwork").toBeGreaterThan(0);
        expect(art.status, "zylph-media://art/<id> HTTP status").toBe(200);
      }

      await run.page.screenshot({ path: join(SCREENS_DIR, "library-scanned.png") });

      // Keyboard list navigation: the list is one tab stop,
      // arrows move the active row, Enter plays it, Home/End jump.
      await run.page.locator(".rows-scroll").focus();
      await run.page.keyboard.press("ArrowDown");
      await run.page.keyboard.press("ArrowDown");
      await expect(run.page.locator('.row[aria-selected="true"] .t-title')).toHaveText("Track 03");
      await run.page.keyboard.press("Enter");
      await expect(run.page.locator(".player .np-title")).toHaveText("Track 03", { timeout: 15_000 });
      await run.page.keyboard.press("End");
      await expect(run.page.locator('.row[aria-selected="true"] .t-title')).toHaveText("Track 12");
      await run.page.keyboard.press("Home");
      await expect(run.page.locator('.row[aria-selected="true"] .t-title')).toHaveText("Track 01");

      // Space belongs to a focused control: it activates the control (navigates to Albums)
      // instead of being swallowed by the global play/pause binding.
      await run.page.locator(".rail .nav-item", { hasText: "Albums" }).focus();
      await run.page.keyboard.press(" ");
      await run.page.waitForSelector(".album-grid .album-card", { timeout: 15_000 });
      await run.page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
      await run.page.waitForSelector(".rows-inner .row", { timeout: 15_000 });

      // Q / E open the immersive view on an inspector tab; G-chord jumps between surfaces.
      await run.page.keyboard.press("q");
      await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
      await expect(run.page.locator(".np-tab.is-on")).toHaveText("Queue");
      await run.page.keyboard.press("e");
      await expect(run.page.locator(".np-tab.is-on")).toHaveText("Audio");
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".win", { timeout: 15_000 });

      await run.page.keyboard.press("g");
      await run.page.keyboard.press("a");
      await run.page.waitForSelector(".album-grid .album-card", { timeout: 15_000 });
      await run.page.keyboard.press("g");
      await run.page.keyboard.press("t");
      await run.page.waitForSelector(".rows-inner .row", { timeout: 15_000 });

      // The sort menu exposes the sorts the query layer supports.
      await run.page.getByRole("button", { name: /^Sort by/ }).click();
      const sortOptions = await run.page.getByRole("menuitemradio").allInnerTexts();
      await run.page.keyboard.press("Escape");
      expect(sortOptions).toEqual(
        expect.arrayContaining(["Recently added", "Title", "Artist", "Album", "Duration", "Last played"]),
      );

      // Sort direction is reversible independently of the field.
      await run.page.getByRole("button", { name: /^Sort by/ }).click();
      await run.page.getByRole("menuitemradio", { name: "Title" }).click();
      // Re-ordering is animated (one short fade), not a hard swap.
      const rowsAnimation = await run.page
        .locator(".rows-frame")
        .evaluate((element) => getComputedStyle(element).animationName);
      expect(rowsAnimation).toBe("rows-in");
      await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Track 01", {
        timeout: 15_000,
      });
      await run.page.getByRole("button", { name: "Sort descending" }).click();
      await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Track 12", {
        timeout: 15_000,
      });
      await run.page.getByRole("button", { name: "Sort ascending" }).click();
      await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("Track 01", {
        timeout: 15_000,
      });
      await run.page.getByRole("button", { name: /^Sort by/ }).click();
      await run.page.getByRole("menuitemradio", { name: "Recently added" }).click();

      // M2/M3 integration: clicking a row drives the engine, and the transport reflects it.
      await run.page.locator(".rows-inner .row").first().click();
      await expect(run.page.locator(".player .np-title")).toHaveText("Track 01", { timeout: 15_000 });
      await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause");

      // Position advancing means the graph is actually running, not just a state flag. Poll:
      // the first second after a load can stall briefly on a device-less audio stack.
      const before = await run.page.locator(".player .time.now").innerText();
      await expect
        .poll(() => run.page.locator(".player .time.now").innerText(), {
          timeout: 8_000,
          intervals: [250, 250, 500, 1_000],
        })
        .not.toBe(before);

      await run.page.screenshot({ path: join(SCREENS_DIR, "library-playing.png") });

      // Browse surfaces: rail navigation, album shelf, album detail.
      await run.page.getByRole("button", { name: /^Albums/ }).click();
      await run.page.waitForSelector(".album-grid .album-card", { timeout: 15_000 });
      await run.page.screenshot({ path: join(SCREENS_DIR, "albums.png") });

      await run.page.locator(".album-grid .album-card").first().click();
      await run.page.waitForSelector(".hero-title", { timeout: 15_000 });
      await run.page.screenshot({ path: join(SCREENS_DIR, "album-detail.png") });

      // The immersive view is an overlay: closing it returns to the album, not to All tracks.
      await run.page.keyboard.press("f");
      await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".hero-title", { timeout: 15_000 });

      await run.page.getByRole("button", { name: /^Artists/ }).click();
      await run.page.waitForSelector(".result-row .t-title", { timeout: 15_000 });
      await run.page.screenshot({ path: join(SCREENS_DIR, "artists.png") });

      // Search: ⌘K focuses the field, typing runs the FTS query, Escape returns to the list.
      await run.page.keyboard.press("Control+k");
      await run.page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search tracks, albums and artists");
      await run.page.keyboard.type("Track 0");
      await run.page.waitForSelector(".search-results .result-row .t-title", { timeout: 15_000 });
      const resultCount = await run.page.locator(".search-results .result-row").count();
      expect(resultCount, "search result rows").toBeGreaterThan(0);
      await run.page.screenshot({ path: join(SCREENS_DIR, "search.png") });

      await run.page.keyboard.press("Escape");
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".table .row .t-title", { timeout: 15_000 });

      // Space must not scroll or type; it toggles the transport.
      // Space belongs to a focused control; put focus back on the page for the global toggle.
      await run.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await run.page.keyboard.press("Space");
      await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Play", {
        timeout: 10_000,
      });

      // Immersive now playing: real spectrum bars, real spectrum panel, both tabs.
      await run.page.getByRole("button", { name: "Open now playing" }).click();
      await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
      const bars = await run.page.locator(".np-spectrum i").count();
      expect(bars, "spectrum bars").toBeGreaterThan(32);
      // Playback is paused here, so the visualiser must be a flat idle row, not a frame loop.
      const barHeights = await run.page
        .locator(".np-spectrum i")
        .evaluateAll((elements) => elements.map((element) => (element as HTMLElement).style.height));
      expect(new Set(barHeights).size, `paused bar heights: ${[...new Set(barHeights)].join(",")}`).toBe(1);
      await run.page.screenshot({ path: join(SCREENS_DIR, "nowplaying.png") });
      // Focus is trapped in the overlay: Tab cycles inside it, never into the library.
      const focusInOverlay = () =>
        run.page.evaluate(() => document.querySelector(".np-overlay")?.contains(document.activeElement) ?? false);
      expect(await focusInOverlay(), "overlay should take focus on open").toBe(true);
      for (let step = 0; step < 8; step += 1) await run.page.keyboard.press("Tab");
      expect(await focusInOverlay(), "Tab escaped the overlay").toBe(true);

      await run.page.getByRole("button", { name: "Queue", exact: true }).click();
      await run.page.waitForSelector(".np-queue, .np-empty", { timeout: 10_000 });
      await run.page.keyboard.press("Escape");
      await run.page.waitForSelector(".win", { timeout: 15_000 });

      // Closing hands focus back to the control that opened the overlay.
      const focusReturned = await run.page.evaluate(
        () => document.activeElement?.getAttribute("aria-label") === "Open now playing",
      );
      expect(focusReturned, "focus should return to the opener").toBe(true);

      // Playlists: create from a row menu, add a second track, open it, then remove one.
      const rowMenus = run.page.getByRole("button", { name: /^Actions for Track 0/ });
      await rowMenus.first().click();
      await run.page.getByRole("menuitem", { name: "New playlist…" }).click();
      const nameInput = run.page.getByRole("textbox", { name: "New playlist name" });
      await nameInput.fill("Tonight");
      await nameInput.press("Enter");
      const railEntry = run.page.locator(".rail .nav-item", { hasText: "Tonight" });
      await railEntry.waitFor({ state: "visible", timeout: 15_000 });

      await rowMenus.nth(1).click();
      await run.page.getByRole("menuitem", { name: "Tonight" }).click();
      await run.page.waitForFunction(
        () => document.querySelectorAll(".rail .nav-item .count").length > 0,
        undefined,
        { timeout: 10_000 },
      );

      await railEntry.click();
      await run.page.waitForSelector(".table-playlist .row .t-title", { timeout: 15_000 });
      expect(await run.page.locator(".table-playlist .row").count(), "playlist rows").toBe(2);
      await run.page.screenshot({ path: join(SCREENS_DIR, "playlist.png") });

      // Playlist actions: the menu exposes rename/import/export/delete; rename is exercised
      // end to end (the two m3u entries open native dialogs that cannot run headless).
      await run.page.getByRole("button", { name: "Playlist actions" }).click();
      await run.page.screenshot({ path: join(SCREENS_DIR, "playlist-actions.png") });
      for (const label of ["Rename playlist…", "Import m3u into playlist…", "Export as m3u…", "Delete playlist"]) {
        await expect(run.page.getByRole("menuitem", { name: label })).toBeVisible();
      }
      await run.page.getByRole("menuitem", { name: "Rename playlist…" }).click();
      const playlistTitle = run.page.getByRole("textbox", { name: "Playlist name" });
      await playlistTitle.fill("Later");
      await playlistTitle.press("Enter");
      await expect(run.page.locator(".rail .nav-item", { hasText: "Later" })).toBeVisible({ timeout: 15_000 });

      await run.page.locator(".table-playlist .row").first().hover();
      await run.page.getByRole("button", { name: "Remove from playlist" }).first().click();
      await run.page.waitForFunction(
        () => document.querySelectorAll(".table-playlist .row").length === 1,
        undefined,
        { timeout: 10_000 },
      );

      expectHealthy(run);
    } finally {
      await run.close();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });


  test("a rescan after a restart prunes files deleted while closed, and missing rows can be removed", async () => {
    const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-e2e-reconcile-home-"));
    const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-reconcile-music-"));
    const musicDir = join(fixtureRoot, "music");
    makeFixtureLibrary(musicDir, 6);

    const scanFolder = async (page: import("@playwright/test").Page): Promise<void> => {
      const scan = await page.evaluate(async (rootPath: string) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const added = await bridge.roots.add({ path: rootPath });
        if (!added.ok) return { ok: false as const, error: `roots.add: ${added.error}` };
        const started = await bridge.scan.start({ full: true });
        if (!started.ok) return { ok: false as const, error: `scan.start: ${started.error}` };
        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
            return { ok: true as const, summary: status.value.lastSummary };
          }
        }
        return { ok: false as const, error: "scan did not finish" };
      }, musicDir);
      expect(scan.ok, JSON.stringify(scan)).toBe(true);
    };

    const first = await launchZylph({ sandboxHome });
    try {
      await waitForLog(first, BRIDGE_LOG);
      await scanFolder(first.page);
      await first.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
      await expect(first.page.locator(".rows-inner .row")).toHaveCount(6);
    } finally {
      await first.close();
    }

    // Delete half the library while the app is not running.
    for (let index = 1; index <= 3; index += 1) {
      rmSync(join(musicDir, `track-${String(index).padStart(2, "0")}.mp3`));
    }

    const second = await launchZylph({ sandboxHome });
    try {
      await waitForLog(second, BRIDGE_LOG);
      await second.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
      await expect(second.page.locator(".rows-inner .row")).toHaveCount(6);

      // Every entry exposes the removal action in its three-dot menu, not only missing rows.
      const firstRow = second.page.locator(".rows-inner .row").first();
      await firstRow.hover();
      await firstRow.locator(".row-menu").click();
      await expect(second.page.getByRole("menuitem", { name: "Remove from library…" })).toBeVisible();
      await second.page.keyboard.press("Escape");

      // The UI Rescan must be a full reconciliation: only then does the prune stage mark the
      // vanished files missing. An incremental rescan leaves stale, unplayable rows behind.
      const previousScanId = await second.page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const status = await bridge.scan.getStatus();
        return status.ok ? (status.value.lastSummary?.scanId ?? 0) : 0;
      });
      await second.page.getByRole("button", { name: "Rescan", exact: true }).click();
      await second.page.waitForFunction(
        async (previous) => {
          const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
          const status = await bridge.scan.getStatus();
          return (
            status.ok &&
            status.value.state === "idle" &&
            (status.value.lastSummary?.scanId ?? 0) > previous &&
            (status.value.lastSummary?.tracksRemoved ?? 0) >= 3
          );
        },
        previousScanId,
        { timeout: 60_000 },
      );

      await expect.poll(async () => second.page.locator(".rows-inner .row").count()).toBe(3);

      // The three missing rows live behind the Missing filter; remove one explicitly.
      await second.page.getByRole("button", { name: "Missing", exact: true }).click();
      await expect(second.page.locator(".rows-inner .row")).toHaveCount(3);
      const firstMissing = second.page.locator(".rows-inner .row").first();
      await firstMissing.hover();
      await firstMissing.locator(".row-menu").click();
      await second.page.getByRole("menuitem", { name: "Remove from library…" }).click();
      await second.page.locator(".track-menu").getByRole("button", { name: "Remove", exact: true }).click();
      await expect.poll(async () => second.page.locator(".rows-inner .row").count()).toBe(2);

      const stats = await second.page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const result = await bridge.library.getStats();
        return result.ok ? result.value : null;
      });
      expect(stats?.missingCount).toBe(2);
      expect(stats?.trackCount).toBe(3);
    } finally {
      await second.close();
      rmSync(sandboxHome, { recursive: true, force: true });
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
});
