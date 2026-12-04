import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import {
  BRIDGE_LOG,
  SCREENS_DIR,
  WINDOW,
  capture,
  expectHealthy,
  expectScreenshotMatchesViewport,
  launchZylph,
  settle,
  setWindowContentSize,
  viewMetrics,
  waitForLog,
} from "./helpers";

/**
 * M3 browse surfaces: album shelf, album detail, artist list, artist detail.
 *
 * The fixture is a real folder of tagged MP3s with per-album embedded covers, indexed through
 * the real IPC surface — no seeded rows, nothing hardcoded in the views. Every screenshot is
 * captured paused, at the 1280x800 design size, after artwork has decoded.
 *
 * Playback is checked last so the four captures stay position-independent.
 */

interface FixtureAlbum {
  artist: string;
  album: string;
  year: number;
  tracks: number;
  /** Muted duotone pair for the embedded cover (artwork is the only place colour lives). */
  cover: readonly [string, string];
}

const FIXTURE: readonly FixtureAlbum[] = [
  { artist: "Nils Frahm", album: "All Melody", year: 2018, tracks: 8, cover: ["0xE3A45C", "0x2B2B33"] },
  { artist: "Nils Frahm", album: "Spaces", year: 2013, tracks: 2, cover: ["0x7D93A4", "0x1B2229"] },
  { artist: "Hania Rani", album: "Esja", year: 2019, tracks: 2, cover: ["0xB0705A", "0x2A1F1C"] },
  { artist: "Ólafur Arnalds", album: "Some Kind of Peace", year: 2020, tracks: 2, cover: ["0x8A9A7B", "0x1E241D"] },
  { artist: "Aphex Twin", album: "Selected Ambient Works", year: 1992, tracks: 2, cover: ["0x8B7FA4", "0x221E28"] },
  { artist: "Bonobo", album: "Migration", year: 2017, tracks: 2, cover: ["0x6E8F8C", "0x18211F"] },
  { artist: "Jon Hopkins", album: "Immunity", year: 2013, tracks: 2, cover: ["0xC2A87B", "0x2A241B"] },
  { artist: "Kiasmos", album: "Kiasmos", year: 2014, tracks: 2, cover: ["0x9A6B6B", "0x241A1A"] },
  { artist: "Ryuichi Sakamoto", album: "async", year: 2017, tracks: 2, cover: ["0x6B7B9A", "0x1B1E24"] },
  { artist: "Roel Funcken", album: "Copper Wound", year: 2011, tracks: 2, cover: ["0xA48C6E", "0x232019"] },
];

const ALBUM_COUNT = FIXTURE.length;

/** Deterministic tagged MP3s, one embedded cover per album, via ffmpeg (same recipe as library.spec). */
function makeFixtureLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  FIXTURE.forEach((entry, albumIndex) => {
    const cover = join(dir, `cover-${albumIndex}.jpg`);
    const [c0, c1] = entry.cover;
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error",
      "-f", "lavfi",
      "-i", `gradients=s=320x320:c0=${c0}:c1=${c1}:x0=${40 + albumIndex * 6}:y0=40:x1=${300 - albumIndex * 4}:y1=300`,
      "-frames:v", "1", cover,
    ]);

    for (let index = 1; index <= entry.tracks; index += 1) {
      const number = String(index).padStart(2, "0");
      execFileSync("ffmpeg", [
        "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", `sine=frequency=${180 + ((albumIndex * 7 + index) * 17) % 600}:duration=3`,
        "-i", cover,
        "-map", "0:a", "-map", "1:v",
        "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
        "-id3v2_version", "3",
        "-metadata", `title=${entry.album} ${number}`,
        "-metadata", `artist=${entry.artist}`,
        "-metadata", `album_artist=${entry.artist}`,
        "-metadata", `album=${entry.album}`,
        "-metadata", `track=${index}`,
        "-metadata", `date=${entry.year}`,
        "-metadata:s:v", "title=Album cover",
        "-metadata:s:v", "comment=Cover (front)",
        join(dir, `a${albumIndex}-t${number}.mp3`),
      ]);
    }
  });
}

/** Adds the fixture folder and runs one full scan through the real IPC surface. */
async function scanFolder(page: Page, rootPath: string): Promise<void> {
  const scan = await page.evaluate(async (folder: string) => {
    const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
    const added = await bridge.roots.add({ path: folder });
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
  }, rootPath);
  expect(scan.ok, JSON.stringify(scan)).toBe(true);
}

/** Capture only once every artwork request has decoded, so the PNGs are reviewable. */
async function waitForArtwork(page: Page): Promise<void> {
  await page.waitForFunction(
    () => Array.from(document.images).every((image) => image.complete),
    null,
    { timeout: 15_000 },
  );
}

/** Tab from wherever focus is until `selector` is active (proves the element is reachable). */
async function tabTo(page: Page, selector: string, maxPresses = 40): Promise<void> {
  for (let press = 0; press < maxPresses; press += 1) {
    const reached = await page.evaluate(
      (target) => document.activeElement?.matches(target) ?? false,
      selector,
    );
    if (reached) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`keyboard focus never reached ${selector} within ${maxPresses} Tab presses`);
}

/** The focused element must show the 2px amber ring from the design system. */
async function expectFocusRing(page: Page): Promise<void> {
  const focus = await page.evaluate(() => {
    const element = document.activeElement;
    if (element === null) return null;
    const style = getComputedStyle(element);
    return {
      visible: element.matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineColor: style.outlineColor,
    };
  });
  expect(focus, "no element has focus").not.toBeNull();
  expect(focus?.visible, "focused element does not match :focus-visible").toBe(true);
  expect(focus?.outlineStyle, "focus ring style").toBe("solid");
  expect(focus?.outlineWidth, "focus ring width").toBe("2px");
  expect(focus?.outlineColor, "focus ring colour").toBe("rgb(242, 188, 124)");
}

/** No screen may push a horizontal scrollbar; the app is a fixed window, not a web page. */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const facts = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(facts.scrollWidth, "the layout must not overflow horizontally at this width").toBeLessThanOrEqual(
    facts.innerWidth,
  );
}

test("empty library shows a shelf empty state with exactly one action", async () => {
  mkdirSync(SCREENS_DIR, { recursive: true });
  const run = await launchZylph();
  try {
    await waitForLog(run, BRIDGE_LOG);
    await setWindowContentSize(run, WINDOW.width, WINDOW.height);
    await settle(run.page);
    const metrics = await viewMetrics(run.page);

    await run.page.getByRole("button", { name: /^Albums/ }).click();
    await run.page.waitForSelector(".stage-empty .es-title", { timeout: 30_000 });
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("No albums yet");
    await expect(run.page.locator(".stage-empty .es-sub")).not.toBeEmpty();
    expect(await run.page.locator(".stage-empty .es-actions button").count(), "one action").toBe(1);
    const emptyShelf = await capture(run.page, join(SCREENS_DIR, "albums-empty.png"));
    expectScreenshotMatchesViewport(emptyShelf, metrics);

    await run.page.getByRole("button", { name: /^Artists/ }).click();
    await expect(run.page.locator(".stage-empty .es-title")).toHaveText("No artists yet");
    await expect(run.page.locator(".stage-empty .es-sub")).not.toBeEmpty();
    expect(await run.page.locator(".stage-empty .es-actions button").count(), "one action").toBe(1);

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("album shelf, album detail, artist list and artist detail render from the index", async () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "zylph-e2e-views-"));
  const musicDir = join(fixtureRoot, "music");
  makeFixtureLibrary(musicDir);
  mkdirSync(SCREENS_DIR, { recursive: true });

  const run = await launchZylph();
  try {
    await waitForLog(run, BRIDGE_LOG);
    await scanFolder(run.page, musicDir);

    // Pin the design size; helpers.settle freezes motion/fonts for deterministic captures.
    await setWindowContentSize(run, WINDOW.width, WINDOW.height);
    await settle(run.page);
    const metrics = await viewMetrics(run.page);
    expect(
      metrics.dpr,
      "UI captures must be 2x (2560x1600)",
    ).toBe(2);

    // --- album shelf ------------------------------------------------------
    await run.page.getByRole("button", { name: /^Albums/ }).click();
    await run.page.waitForSelector(".album-grid .album-card .album-name", { timeout: 30_000 });
    await expect(run.page.locator(".page-title").first()).toHaveText("Albums");
    await expect(run.page.locator(".page-meta").first()).toContainText(`${ALBUM_COUNT} albums`);
    expect(await run.page.locator(".album-grid .album-card").count(), "album cards").toBe(ALBUM_COUNT);
    await expect(run.page.locator(".album-grid .album-name").first()).toHaveText("All Melody");

    const coverServed = await run.page
      .locator(".album-grid .album-cover")
      .first()
      .evaluate((element) => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0);
    expect(coverServed, "album art served over zylph-media://").toBe(true);

    await waitForArtwork(run.page);
    const albumsShot = await capture(run.page, join(SCREENS_DIR, "albums.png"));
    expectScreenshotMatchesViewport(albumsShot, metrics);

    // Keyboard: the first card is reachable by Tab, shows the amber ring and opens on Enter.
    await tabTo(run.page, ".album-card");
    await expectFocusRing(run.page);
    await run.page.keyboard.press("Enter");
    await expect(run.page.locator(".hero-title")).toHaveText("All Melody", { timeout: 30_000 });

    // --- album detail -----------------------------------------------------
    await expect(run.page.locator(".hero-kicker")).toContainText("Album");
    await expect(run.page.locator(".hero-kicker")).toContainText("2018");
    await expect(run.page.locator(".hero-sub")).toContainText("Nils Frahm");
    await expect(run.page.locator(".hero-sub")).toContainText("8 tracks");
    await expect(run.page.locator(".hero-actions .btn-primary")).toHaveText("Play");
    await expect(run.page.locator(".hero-actions .btn-ghost")).toHaveText("Shuffle");

    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 30_000 });
    expect(
      await run.page.locator(".rows-inner .row").count(),
      "album tracklist rows",
    ).toBeGreaterThan(0);
    await expect(run.page.locator(".rows-inner .row .t-title").first()).toHaveText("All Melody 01");
    expect(
      await run.page.locator(".cell-album").count(),
      "an album's own tracklist must not repeat its album column",
    ).toBe(0);

    await waitForArtwork(run.page);
    const albumShot = await capture(run.page, join(SCREENS_DIR, "album.png"));
    expectScreenshotMatchesViewport(albumShot, metrics);

    // --- artist list ------------------------------------------------------
    await run.page.getByRole("button", { name: /^Artists/ }).click();
    await run.page.waitForSelector(".result-row .t-title", { timeout: 30_000 });
    await expect(run.page.locator(".page-title").first()).toHaveText("Artists");
    await expect(run.page.locator(".page-meta").first()).toContainText("9 artists");
    expect(await run.page.locator(".result-row").count(), "artist rows").toBe(9);
    const nilsSub = await run.page
      .locator(".result-row")
      .filter({ hasText: "Nils Frahm" })
      .locator(".t-sub")
      .innerText();
    expect(nilsSub).toBe("2 albums · 10 tracks");

    await waitForArtwork(run.page);
    const artistsShot = await capture(run.page, join(SCREENS_DIR, "artists.png"));
    expectScreenshotMatchesViewport(artistsShot, metrics);

    // --- artist detail ----------------------------------------------------
    await run.page.locator(".result-row").filter({ hasText: "Nils Frahm" }).click();
    await expect(run.page.locator(".page-title").first()).toHaveText("Nils Frahm", { timeout: 30_000 });
    await expect(run.page.locator(".page-meta").first()).toContainText("2 albums");
    await expect(run.page.locator(".page-meta").first()).toContainText("10 tracks");
    expect(await run.page.locator(".album-grid .album-card").count(), "artist album cards").toBe(2);

    await waitForArtwork(run.page);
    const artistShot = await capture(run.page, join(SCREENS_DIR, "artist.png"));
    expectScreenshotMatchesViewport(artistShot, metrics);

    // --- playback wiring (checked after the captures so the PNGs stay paused) ---
    await run.page.getByRole("button", { name: /^Albums/ }).click();
    await run.page.waitForSelector(".album-grid .album-card", { timeout: 30_000 });
    await run.page.locator(".album-grid .album-card").filter({ hasText: "All Melody" }).click();
    await expect(run.page.locator(".hero-title")).toHaveText("All Melody", { timeout: 30_000 });
    await run.page.locator(".hero-actions .btn-primary").click();
    await expect(run.page.locator(".player .np-title")).toHaveText("All Melody 01", { timeout: 15_000 });
    await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Pause");
    await run.page.locator(".player .tbtn-main").click();
    await expect(run.page.locator(".player .tbtn-main")).toHaveAttribute("aria-label", "Play");

    // --- artist rows are keyboard-operable too ---------------------------
    await run.page.getByRole("button", { name: /^Artists/ }).click();
    await run.page.waitForSelector(".result-row .t-title", { timeout: 30_000 });
    await tabTo(run.page, ".result-row");
    await expectFocusRing(run.page);
    await run.page.keyboard.press("Enter");
    await expect(run.page.locator(".page-title").first()).toHaveText("Aphex Twin", { timeout: 30_000 });

    // --- narrow window: nothing clips at the 960px minimum ----------------
    await setWindowContentSize(run, 960, 600);
    await run.page.waitForTimeout(200);
    await expectNoHorizontalOverflow(run.page);

    await run.page.getByRole("button", { name: /^Albums/ }).click();
    await run.page.waitForSelector(".album-grid .album-card", { timeout: 30_000 });
    await expectNoHorizontalOverflow(run.page);
    const columns = await run.page.evaluate(() => {
      const grid = document.querySelector(".album-grid");
      if (!(grid instanceof HTMLElement)) return 0;
      return getComputedStyle(grid).gridTemplateColumns.split(" ").filter(Boolean).length;
    });
    expect(columns, "album grid columns at 960px").toBeGreaterThanOrEqual(3);

    await run.page.locator(".album-grid .album-card").filter({ hasText: "All Melody" }).click();
    await expect(run.page.locator(".hero-title")).toHaveText("All Melody", { timeout: 30_000 });
    await expectNoHorizontalOverflow(run.page);
    const hero = await run.page.evaluate(() => {
      const title = document.querySelector(".hero-title")?.getBoundingClientRect();
      const stage = document.querySelector(".stage")?.getBoundingClientRect();
      if (!title || !stage) return null;
      return { titleLeft: title.left, titleRight: title.right, stageLeft: stage.left, stageRight: stage.right };
    });
    expect(hero, "album hero must exist").not.toBeNull();
    if (hero !== null) {
      expect(hero.titleLeft, "hero title starts inside the stage").toBeGreaterThanOrEqual(hero.stageLeft - 1);
      expect(hero.titleRight, "hero title stays inside the stage").toBeLessThanOrEqual(hero.stageRight + 1);
    }

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
