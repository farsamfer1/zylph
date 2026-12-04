import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { SCREENS_DIR, expectHealthy, launchZylph } from "./helpers";

/**
 * Fallback artwork: a library file with no embedded art must
 * render a deterministic graphic sleeve cover, never an empty grey square. The fixture album with no
 * cover proves both the track row and the album shelf fall back; the covered album proves real
 * extracted art still wins.
 */

const COVERED = "Covered Album";
const BARE = "Bare Album";

function makeMixedLibrary(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const cover = join(dir, "cover.jpg");
  execFileSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "gradients=s=320x320:c0=0xE3A45C:c1=0x2B2B33:x0=40:y0=40:x1=300:y1=300",
    "-frames:v", "1", cover,
  ]);

  const encode = (file: string, title: string, album: string, track: number, withArt: boolean): void => {
    const args = ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=${220 + track * 30}:duration=3`];
    if (withArt) args.push("-i", cover, "-map", "0:a", "-map", "1:v", "-c:v", "copy", "-disposition:v", "attached_pic");
    args.push(
      "-c:a", "libmp3lame", "-q:a", "7", "-id3v2_version", "3",
      "-metadata", `title=${title}`, "-metadata", "artist=Fallback Test",
      "-metadata", `album=${album}`, "-metadata", `track=${track}`,
      file,
    );
    execFileSync("ffmpeg", args);
  };

  encode(join(dir, "01-with-cover.mp3"), "With cover", COVERED, 1, true);
  encode(join(dir, "02-no-cover.mp3"), "Without cover", BARE, 1, false);
}

test("missing embedded art renders a deterministic fallback cover", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-art-"));
  const musicDir = join(root, "music");
  const run = await launchZylph();
  try {
    makeMixedLibrary(musicDir);
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const scan = await run.page.evaluate(
      async ({ dir }: { dir: string }) => {
        const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
        const added = await bridge.roots.add({ path: dir });
        if (!added.ok) return { ok: false as const, error: added.error };
        const started = await bridge.scan.start({ full: true });
        if (!started.ok) return { ok: false as const, error: started.error };
        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const status = await bridge.scan.getStatus();
          if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
            return { ok: true as const };
          }
        }
        return { ok: false as const, error: "scan did not finish within 40s" };
      },
      { dir: musicDir },
    );
    expect(scan.ok, JSON.stringify(scan)).toBe(true);

    await run.page.waitForSelector(".rows-inner .row img.art", { timeout: 30_000 });
    await run.page.waitForFunction(
      () => document.querySelectorAll(".rows-inner .row").length >= 2,
      undefined,
      { timeout: 30_000 },
    );

    const sources = await run.page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLImageElement>(".rows-inner .row img.art")).map(
        (image) => image.getAttribute("src") ?? "",
      ),
    );
    const fallbacks = sources.filter((src) => src.startsWith("data:image/svg+xml"));
    const extracted = sources.filter((src) => src.startsWith("zylph-media://art/"));
    expect(extracted.length, `extracted art rows (sources: ${sources.join(" | ")})`).toBeGreaterThan(0);
    expect(fallbacks.length, `fallback art rows (sources: ${sources.join(" | ")})`).toBeGreaterThan(0);

    // The fallback is deterministic: the same row renders the same cover again after a reload.
    const firstFallback = fallbacks[0];
    await run.page.reload();
    await run.page.waitForSelector(".rows-inner .row img.art", { timeout: 20_000 });
    const again = await run.page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLImageElement>(".rows-inner .row img.art")).map(
        (image) => image.getAttribute("src") ?? "",
      ),
    );
    expect(again).toContain(firstFallback);

    await run.page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll<HTMLImageElement>(".rows-inner .row img.art")).every(
          (image) => image.complete && image.naturalWidth > 0,
        ),
      undefined,
      { timeout: 10_000 },
    );
    await run.page.screenshot({ path: join(SCREENS_DIR, "fallback-art.png") });

    // The album shelf shows the same rule: one real cover, one generated cover.
    await run.page.getByRole("button", { name: /^Albums/ }).click();
    // Wait for real covers, not the grid's skeleton cards (same class, no <img>).
    await run.page.waitForSelector(".album-grid .album-card img.album-cover", { timeout: 15_000 });
    await run.page.waitForFunction(
      () => document.querySelectorAll(".album-grid .album-card img.album-cover").length >= 2,
      undefined,
      { timeout: 15_000 },
    );
    const covers = await run.page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLImageElement>(".album-grid .album-cover")).map(
        (image) => image.getAttribute("src") ?? "",
      ),
    );
    expect(covers.some((src) => src.startsWith("data:image/svg+xml"))).toBe(true);
    expect(covers.some((src) => src.startsWith("zylph-media://art/"))).toBe(true);
    await run.page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll<HTMLImageElement>(".album-grid .album-cover")).every(
          (image) => image.complete && image.naturalWidth > 0,
        ),
      undefined,
      { timeout: 10_000 },
    );
    await run.page.screenshot({ path: join(SCREENS_DIR, "fallback-albums.png") });

    expectHealthy(run);
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
