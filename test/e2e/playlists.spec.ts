import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { expectHealthy, launchZylph, type ZylphApp } from "./helpers";

/**
 * Playlist-page regressions: deleting the open playlist must leave the page (it used to sit on
 * an empty skeleton, which also disabled the three-dot menu), and duplicate names must be
 * reported instead of silently doing nothing.
 */

async function createPlaylist(run: ZylphApp, name: string): Promise<void> {
  await run.page.getByRole("button", { name: "New playlist" }).click();
  const input = run.page.getByRole("textbox", { name: "New playlist name" });
  await input.fill(name);
  await input.press("Enter");
  await expect(run.page.locator(".page-title", { hasText: name })).toBeVisible({ timeout: 10_000 });
}

async function deleteOpenPlaylist(run: ZylphApp): Promise<void> {
  await run.page.getByRole("button", { name: "Playlist actions" }).click();
  const menu = run.page.locator(".track-menu");
  await expect(menu).toBeVisible();
  // The page sits in a transformed `.stage`; the menu must still be positioned against the
  // viewport (portal), not shifted by the rail/titlebar, or it opens off the right edge.
  const box = await menu.boundingBox();
  const viewport = await run.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
  await run.page.getByRole("menuitem", { name: "Delete playlist" }).click();
  await run.page.getByRole("button", { name: "Delete playlist" }).click();
}

test("deleting the open playlist returns to the library and leaves the UI usable", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Keep me");
    await createPlaylist(run, "Delete me");

    await deleteOpenPlaylist(run);

    // The deleted playlist is gone and the page falls back to the library. Previously the
    // route stayed on the deleted id, showing a skeleton and a disabled actions button.
    await expect(run.page.locator(".page-title", { hasText: "All tracks" })).toBeVisible({
      timeout: 10_000,
    });
    await expect(run.page.locator(".rail .nav-item", { hasText: "Delete me" })).toHaveCount(0);
    await expect(run.page.locator(".rail .nav-item", { hasText: "Keep me" })).toHaveCount(1);

    // A newly created playlist still has a working three-dot menu.
    await createPlaylist(run, "Next one");
    await run.page.getByRole("button", { name: "Playlist actions" }).click();
    await expect(run.page.locator(".track-menu")).toBeVisible();
    await run.page.keyboard.press("Escape");

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("a deleted playlist shows an unavailable state instead of a skeleton", async () => {
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Gone soon");
    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();

    // Delete it behind the store's back, as a stale restored session or another window would:
    // the rail still names it, but playlists.get now returns null instead of an error.
    await page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const list = await bridge.playlists.list({ offset: 0, limit: 50 });
      if (!list.ok) throw new Error(list.error);
      const playlist = list.value.items.find((entry) => entry.name === "Gone soon");
      if (!playlist) throw new Error("playlist was not created");
      const deleted = await bridge.playlists.delete({ playlistId: playlist.id });
      if (!deleted.ok) throw new Error(deleted.error);
    });

    await page.locator(".rail .nav-item", { hasText: "Gone soon" }).click();
    await expect(page.locator(".es-title")).toHaveText("This playlist is unavailable", {
      timeout: 10_000,
    });
    await expect(page.locator(".es-sub")).toContainText("This playlist no longer exists.");
    await expect(page.getByRole("button", { name: "Back to library" })).toBeVisible();

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("new playlists appear in the rail in alphabetical order", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Zed list");
    await createPlaylist(run, "Alpha list");

    const names = await run.page
      .locator(".rail .nav-item .rail-item-label")
      .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ""));
    const alpha = names.indexOf("Alpha list");
    const zed = names.indexOf("Zed list");
    expect(alpha).toBeGreaterThan(-1);
    expect(zed).toBeGreaterThan(-1);
    expect(alpha).toBeLessThan(zed);
    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("duplicate playlist names surface an error on rename and on create", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "One");
    await createPlaylist(run, "Two");

    // Rename Two to One: the title must stay Two and an error must be visible on the page.
    await run.page.getByRole("button", { name: "Playlist actions" }).click();
    await run.page.getByRole("menuitem", { name: "Rename playlist…" }).click();
    const renameInput = run.page.getByRole("textbox", { name: "Playlist name" });
    await renameInput.fill("One");
    await renameInput.press("Enter");
    await expect(run.page.locator("main").getByRole("alert")).toContainText(/already exists/i);
    await expect(run.page.locator(".page-title", { hasText: "Two" })).toBeVisible();

    // The rail's new-playlist form reports the same conflict and stays open for correction.
    await run.page.getByRole("button", { name: "New playlist" }).click();
    const railInput = run.page.getByRole("textbox", { name: "New playlist name" });
    await railInput.fill("One");
    await railInput.press("Enter");
    await expect(
      run.page.locator('nav[aria-label="Library"]').getByRole("alert"),
    ).toContainText(/already exists/i);
    await expect(railInput).toBeVisible();
    await railInput.press("Escape");

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("renaming a playlist re-sorts the rail", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Zed list");
    await createPlaylist(run, "Alpha list");

    await run.page.getByRole("button", { name: "Playlist actions" }).click();
    await run.page.getByRole("menuitem", { name: "Rename playlist…" }).click();
    const rename = run.page.getByRole("textbox", { name: "Playlist name" });
    await rename.fill("Zulu list");
    await rename.press("Enter");
    await expect(run.page.locator(".page-title", { hasText: "Zulu list" })).toBeVisible({
      timeout: 10_000,
    });

    // The rail mirrors the database's alphabetical order: after the rename the former
    // "Alpha list" must sit after "Zed list", not keep its old first slot.
    await expect
      .poll(async () => {
        const names = await run.page
          .locator(".rail .nav-item .rail-item-label")
          .evaluateAll((nodes) => nodes.map((node) => node.textContent?.trim() ?? ""));
        return names.join("|");
      })
      .toBe("Zed list|Zulu list");

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("the playlist menu resets the delete confirmation and its trigger toggles it", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Menu test");
    const trigger = run.page.getByRole("button", { name: "Playlist actions" });
    const menu = run.page.locator(".track-menu");

    await trigger.click();
    await run.page.getByRole("menuitem", { name: "Delete playlist" }).click();
    await expect(menu).toContainText("Delete this playlist?");
    await run.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    // Reopening must show the normal actions, not a delete confirmation left over from the
    // previous menu session.
    await trigger.click();
    await expect(menu.getByRole("menuitem", { name: "Rename playlist…" })).toBeVisible();
    await expect(menu).not.toContainText("Delete this playlist?");

    // The trigger is a toggle: clicking it while open closes the menu.
    await trigger.click();
    await expect(menu).toHaveCount(0);

    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("the playlist menu returns focus to its item when the delete confirmation is kept", async () => {
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });
    await createPlaylist(run, "Focus test");
    const trigger = run.page.getByRole("button", { name: "Playlist actions" });
    const menu = run.page.locator(".track-menu");

    await trigger.click();
    await run.page.getByRole("menuitem", { name: "Delete playlist" }).click();
    await run.page.getByRole("button", { name: "Keep", exact: true }).click();

    // "Keep" unmounts when the confirmation closes; focus must land back on the menu item
    // that opened it, not on <body> (which would strand the menu's arrow-key navigation).
    await expect
      .poll(() =>
        run.page.evaluate(() => document.activeElement?.textContent?.trim() ?? ""),
      )
      .toBe("Delete playlist");
    await expect(menu.getByRole("menuitem", { name: "Delete playlist" })).toBeFocused();

    await run.page.keyboard.press("Escape");
    expectHealthy(run);
  } finally {
    await run.close();
  }
});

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
    "-metadata", "artist=Playlist Artist",
    "-metadata", "album=Playlist Album",
    file,
  ]);
}

test("a playlist whose tracks are all missing cannot be played", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-playlist-home-"));
  const root = mkdtempSync(join(tmpdir(), "zylph-playlist-music-"));
  const musicDir = join(root, "music");
  mkdirSync(musicDir, { recursive: true });
  const track = join(musicDir, "01-gone.mp3");
  encode(track, "Gone");

  const run = await launchZylph({ sandboxHome });
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.evaluate(async (dir: string) => {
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
    }, musicDir);
    await expect(page.locator(".rows-inner .row")).toHaveCount(1, { timeout: 20_000 });

    // A one-item playlist built through the UI rail; the item is added through the bridge so
    // this spec stays about the playlist page.
    await createPlaylist(run, "Missing only");
    await page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const list = await bridge.playlists.list({ offset: 0, limit: 10 });
      if (!list.ok) throw new Error(list.error);
      const playlist = list.value.items.find((entry) => entry.name === "Missing only");
      if (!playlist) throw new Error("playlist was not created");
      const tracks = await bridge.library.queryTracks({ offset: 0, limit: 10 });
      if (!tracks.ok || tracks.value.items.length !== 1) throw new Error("expected one indexed track");
      const added = await bridge.playlists.addTracks({
        playlistId: playlist.id,
        trackIds: [tracks.value.items[0]!.id],
      });
      if (!added.ok) throw new Error(added.error);
    });

    // The file disappears, a rescan flags the row missing: the playlist keeps its item.
    rmSync(track);
    await page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
      }
      throw new Error("rescan did not finish");
    });

    // An all-missing index must not fall back to the onboarding empty state: the toolbar and
    // the Missing chip stay reachable so the rows can be inspected or removed.
    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
    await expect(page.getByRole("button", { name: "Missing", exact: true })).toBeVisible();
    await expect(page.locator(".es-title")).toContainText("Everything is missing");
    await page.getByRole("button", { name: "Show missing tracks" }).click();
    await expect(page.locator(".rows-inner .row")).toHaveCount(1, { timeout: 20_000 });

    // Leave and re-enter the playlist so its detail is loaded after the rescan.
    await page.locator(".rail .nav-item", { hasText: "Missing only" }).click();
    await expect(page.locator(".badge-missing")).toHaveCount(1, { timeout: 20_000 });
    // Nothing in this playlist has a file behind it, so queueing it could only fail at load
    // time: both playback actions stay disabled instead of starting a run of load errors.
    await expect(page.locator(".head-actions").getByRole("button", { name: "Play", exact: true })).toBeDisabled();
    await expect(page.locator(".head-actions").getByRole("button", { name: "Shuffle" })).toBeDisabled();

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(sandboxHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("removing a track from the library updates the playlist counts in the rail", async () => {
  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    // Two indexed tracks (a real fixture root keeps the scan honest) in one playlist.
    const root = mkdtempSync(join(tmpdir(), "zylph-playlist-count-"));
    const musicDir = join(root, "music");
    mkdirSync(musicDir, { recursive: true });
    encode(join(musicDir, "01-one.mp3"), "One");
    encode(join(musicDir, "02-two.mp3"), "Two");
    try {
      await page.evaluate(async (dir: string) => {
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
      }, musicDir);
      await expect(page.locator(".rows-inner .row")).toHaveCount(2, { timeout: 20_000 });

      await createPlaylist(run, "Count me");
      await page.evaluate(async () => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const list = await bridge.playlists.list({ offset: 0, limit: 10 });
        const tracks = await bridge.library.queryTracks({ offset: 0, limit: 10 });
        if (!list.ok || !tracks.ok) throw new Error("bridge read failed");
        const playlist = list.value.items.find((entry) => entry.name === "Count me");
        if (!playlist) throw new Error("playlist was not created");
        const added = await bridge.playlists.addTracks({
          playlistId: playlist.id,
          trackIds: tracks.value.items.map((track) => track.id),
        });
        if (!added.ok) throw new Error(added.error);
      });

      const railCount = page.locator(".rail .nav-item", { hasText: "Count me" }).locator(".count");
      // Leaving and re-entering the playlist refreshes the rail from the database, which is
      // how the counts get there after the bridge-side add.
      await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
      await page.locator(".rail .nav-item", { hasText: "Count me" }).click();
      await expect(page.locator("main .page-title", { hasText: "Count me" })).toBeVisible({ timeout: 20_000 });
      await expect(railCount).toHaveText("2", { timeout: 20_000 });

      // Remove one of the two tracks from the library; its playlist item cascades away, so
      // the rail must stop claiming the playlist has two tracks.
      await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
      await page.getByRole("button", { name: "Actions for One" }).click();
      await page.getByRole("menuitem", { name: "Remove from library…" }).click();
      await page.getByRole("button", { name: "Remove", exact: true }).click();
      await expect(railCount).toHaveText("1", { timeout: 20_000 });
      await expect(page.locator(".rows-inner .row")).toHaveCount(1, { timeout: 20_000 });

      expectHealthy(run);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    await run.close();
  }
});

test("the track menu does not offer to queue a track that is missing", async () => {
  const sandboxHome = mkdtempSync(join(tmpdir(), "zylph-missing-menu-home-"));
  const root = mkdtempSync(join(tmpdir(), "zylph-missing-menu-music-"));
  const musicDir = join(root, "music");
  mkdirSync(musicDir, { recursive: true });
  // Two tracks: one stays playable so the toolbar (and the Missing chip) is still on screen.
  const gone = join(musicDir, "01-gone.mp3");
  encode(gone, "Gone");
  encode(join(musicDir, "02-here.mp3"), "Here");

  const run = await launchZylph({ sandboxHome });
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    await page.evaluate(async (dir: string) => {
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
    }, musicDir);
    await expect(page.locator(".rows-inner .row")).toHaveCount(2, { timeout: 20_000 });

    rmSync(gone);
    await page.evaluate(async () => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) return;
      }
      throw new Error("rescan did not finish");
    });
    await expect.poll(async () => (await bridgeStats(page)).missingCount, { timeout: 20_000 }).toBe(1);

    await page.getByRole("button", { name: "Missing", exact: true }).click();
    await expect(page.locator(".rows-inner .row")).toHaveCount(1, { timeout: 20_000 });
    await page.getByRole("button", { name: "Actions for Gone" }).click();
    // The rest of the menu is there; only the actions that would load a file are not.
    const menu = page.locator(".track-menu");
    await expect(menu).toContainText("Remove from library…");
    await expect(menu).not.toContainText("Add to queue");
    await expect(menu).not.toContainText("Play next");

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(sandboxHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
