import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { makeFixtureLibrary } from "../fixtures/makeLibrary";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Playlist pages are capped at 500 rows, but Play/Shuffle are playlist actions, not page
 * actions: they must fetch every page before queueing. The last loaded row must also be
 * allowed to move down when the playlist continues past the page.
 */

test("Play queues a playlist longer than one page and the last page row can move down", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "zylph-long-playlist-"));
  const musicDir = join(workspace, "music");
  await makeFixtureLibrary({ root: musicDir, count: 500, durationSeconds: 0.05 });
  // A long first track makes the queue assertion stable while playback starts.
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "sine=frequency=220:duration=30",
    "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
    "-metadata", "title=Long Intro",
    "-metadata", "artist=Long Artist",
    "-metadata", "album=Long Album",
    join(musicDir, "long-intro.mp3"),
  ]);

  const run = await launchZylph();
  const { page } = run;
  try {
    await page.waitForSelector(".win", { timeout: 20_000 });
    const seeded = await page.evaluate(async (rootPath: string) => {
      const api = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await api.roots.add({ path: rootPath });
      if (!added.ok) throw new Error(added.error);
      const started = await api.scan.start({ full: true });
      if (!started.ok) throw new Error(started.error);
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await api.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) break;
      }
      const first = await api.library.queryTracks({ offset: 0, limit: 500 });
      const second = await api.library.queryTracks({ offset: 500, limit: 500 });
      if (!first.ok || !second.ok) throw new Error("could not read indexed tracks");
      const all = [...first.value.items, ...second.value.items];
      const intro = all.find((track) => track.title === "Long Intro");
      if (!intro) throw new Error("the long intro track was not indexed");
      return { indexed: all.length, ordered: [intro.id, ...all.filter((track) => track.id !== intro.id).map((track) => track.id)] };
    }, musicDir);

    expect(seeded.indexed).toBe(501);

    // Create through the rail (the store/rail must know it), then fill it through the bridge.
    await page.getByRole("button", { name: "New playlist" }).click();
    const nameInput = page.getByRole("textbox", { name: "New playlist name" });
    await nameInput.fill("Long playlist");
    await nameInput.press("Enter");
    await expect(page.locator(".page-title", { hasText: "Long playlist" })).toBeVisible();
    const added = await page.evaluate(async (trackIds: number[]) => {
      const api = (window as unknown as { zylph: ZylphApi }).zylph;
      const list = await api.playlists.list({ offset: 0, limit: 10 });
      if (!list.ok) throw new Error(list.error);
      const playlist = list.value.items.find((entry) => entry.name === "Long playlist");
      if (!playlist) throw new Error("playlist was not created");
      const result = await api.playlists.addTracks({ playlistId: playlist.id, trackIds });
      if (!result.ok) throw new Error(result.error);
      return result.value.added;
    }, seeded.ordered);
    expect(added).toBe(501);

    // Leave and re-enter so the playlist detail is loaded after the bridge-side add.
    await page.locator(".rail .nav-item", { hasText: "All tracks" }).click();
    await page.locator(".rail .nav-item", { hasText: "Long playlist" }).click();
    await expect(page.locator(".page-title", { hasText: "Long playlist" })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator(".page-meta")).toContainText("501");
    await expect(page.locator(".playlist-row")).toHaveCount(500);

    // The 500th loaded row (index 499) is not the end of the playlist: Move down must be live.
    await expect(page.getByRole("button", { name: "Move down" }).nth(499)).toBeEnabled();

    await page.locator(".head-actions").getByRole("button", { name: "Play", exact: true }).click();
    await expect(page.locator(".np-title", { hasText: "Long Intro" })).toBeVisible({
      timeout: 20_000,
    });
    // 501 queued, cursor on the first: 500 up next. A page-limited queue would read 499.
    await expect(page.getByRole("button", { name: "Open queue, 500 up next" })).toBeVisible({
      timeout: 10_000,
    });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});
