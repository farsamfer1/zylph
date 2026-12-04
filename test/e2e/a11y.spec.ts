import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ZylphApi } from "../../src/shared/ipc";
import { launchZylph } from "./helpers";

/**
 * Accessibility invariants.
 *
 * No external audit library: these are the regressions that actually happened while building
 * (decorative spans that looked like buttons, a mouse-only seek bar, unlabeled controls). Every
 * surface in the app is walked and the same invariants are asserted on each.
 */

interface Finding {
  rule: string;
  detail: string;
}

function auditPage(): Finding[] {
  const findings: Finding[] = [];

  const accessibleName = (element: Element): string => {
    const label = element.getAttribute("aria-label")?.trim();
    if (label) return label;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (text) return text;
    }
    const title = element.getAttribute("title")?.trim();
    if (title) return title;
    return (element.textContent ?? "").trim();
  };

  const describe = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    const id = element.id ? `#${element.id}` : "";
    const cls = element.className && typeof element.className === "string"
      ? `.${element.className.trim().split(/\s+/).slice(0, 3).join(".")}`
      : "";
    return `${tag}${id}${cls}`;
  };

  // 1. Every interactive control has an accessible name.
  for (const element of document.querySelectorAll("button, a[href], [role='button']")) {
    if (element.getAttribute("aria-hidden") === "true") continue;
    if (accessibleName(element) === "") {
      findings.push({ rule: "control-name", detail: describe(element) });
    }
  }

  // 2. Every form control is labeled.
  for (const element of document.querySelectorAll("input, select, textarea")) {
    const hasLabel =
      element.getAttribute("aria-label") !== null ||
      element.getAttribute("aria-labelledby") !== null ||
      element.closest("label") !== null ||
      (element.id !== "" && document.querySelector(`label[for='${element.id}']`) !== null);
    if (!hasLabel) findings.push({ rule: "control-label", detail: describe(element) });
  }

  // 3. Images declare alt (empty alt is correct for decorative art next to the title).
  for (const image of document.querySelectorAll("img")) {
    if (!image.hasAttribute("alt")) findings.push({ rule: "image-alt", detail: describe(image) });
  }

  // 4. Sliders expose their value.
  for (const slider of document.querySelectorAll("[role='slider']")) {
    if (slider.getAttribute("aria-valuenow") === null || !slider.getAttribute("aria-label")) {
      findings.push({ rule: "slider-value", detail: describe(slider) });
    }
  }

  // 5. Nothing focusable hides inside an aria-hidden subtree.
  for (const hidden of document.querySelectorAll("[aria-hidden='true']")) {
    if (hidden.querySelector("button, a[href], input, select, textarea, [tabindex='0']")) {
      findings.push({ rule: "focus-in-hidden", detail: describe(hidden) });
    }
  }

  // 6. No duplicate ids (aria-activedescendant and labels depend on uniqueness).
  const seen = new Set<string>();
  for (const element of document.querySelectorAll("[id]")) {
    const id = element.id;
    if (seen.has(id)) findings.push({ rule: "duplicate-id", detail: id });
    seen.add(id);
  }

  // 7. No nested buttons (invalid HTML, confuses assistive tech).
  for (const button of document.querySelectorAll("button")) {
    if (button.querySelector("button")) findings.push({ rule: "nested-button", detail: describe(button) });
  }

  return findings;
}

async function expectAccessible(page: Page, surface: string): Promise<void> {
  const findings = await page.evaluate(auditPage);
  expect(findings, `${surface}: ${JSON.stringify(findings)}`).toEqual([]);
}

const ARTIST = "A11y Artist";
const ALBUM = "A11y Album";

function makeFixture(dir: string, trackCount: number): void {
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
      "-f", "lavfi", "-i", `sine=frequency=${220 + index * 40}:duration=3`,
      "-i", cover,
      "-map", "0:a", "-map", "1:v",
      "-c:a", "libmp3lame", "-q:a", "7", "-c:v", "copy", "-disposition:v", "attached_pic",
      "-id3v2_version", "3",
      "-metadata", `title=A11y Track ${index}`,
      "-metadata", `artist=${ARTIST}`,
      "-metadata", `album=${ALBUM}`,
      "-metadata", `track=${index}`,
      join(dir, `a-${index}.mp3`),
    ]);
  }
}

test("every surface keeps the accessibility invariants", async () => {
  const root = mkdtempSync(join(tmpdir(), "zylph-a11y-"));
  const musicDir = join(root, "music");
  makeFixture(musicDir, 4);
  const run = await launchZylph();
  try {
    await run.page.waitForSelector(".win", { timeout: 20_000 });

    const scan = await run.page.evaluate(async (dir: string) => {
      const bridge = (window as unknown as { zylph: ZylphApi }).zylph;
      const added = await bridge.roots.add({ path: dir });
      if (!added.ok) return { ok: false as const, error: added.error };
      await bridge.scan.start({ full: true });
      const deadline = Date.now() + 40_000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const status = await bridge.scan.getStatus();
        if (status.ok && status.value.state === "idle" && status.value.lastSummary) {
          return { ok: true as const };
        }
      }
      return { ok: false as const, error: "scan timeout" };
    }, musicDir);
    expect(scan.ok, JSON.stringify(scan)).toBe(true);

    await run.page.waitForSelector(".rows-inner .row .t-title", { timeout: 20_000 });
    await expectAccessible(run.page, "tracks");

    // Play so the transport is populated, then walk the rest.
    await run.page.locator(".rows-inner .row").first().click();
    await expect(run.page.locator(".player .np-title")).toHaveText("A11y Track 1", { timeout: 15_000 });
    await expectAccessible(run.page, "tracks while playing");

    await run.page.getByRole("button", { name: /^Albums/ }).click();
    await run.page.waitForSelector(".album-grid .album-card", { timeout: 15_000 });
    await expectAccessible(run.page, "albums");

    await run.page.locator(".album-grid .album-card").first().click();
    await run.page.waitForSelector(".hero-title", { timeout: 15_000 });
    await expectAccessible(run.page, "album detail");

    await run.page.getByRole("button", { name: /^Artists/ }).click();
    await run.page.waitForSelector(".result-row .t-title", { timeout: 15_000 });
    await expectAccessible(run.page, "artists");

    await run.page.getByRole("button", { name: /^Folders/ }).click();
    await run.page.waitForSelector(".set-stats, .stage", { timeout: 15_000 });
    await expectAccessible(run.page, "folders");

    // Preferences live in the application menu (top-right), not in the rail.
    await run.page.getByRole("button", { name: "Application menu" }).click();
    await run.page.getByRole("menuitem", { name: "Preferences" }).click();
    await run.page.waitForSelector(".prefs", { timeout: 15_000 });
    await expectAccessible(run.page, "preferences");

    await run.page.getByRole("button", { name: "Open now playing" }).click();
    await run.page.waitForSelector(".np-overlay", { timeout: 15_000 });
    await expectAccessible(run.page, "now playing (audio)");
    await run.page.getByRole("button", { name: "Queue", exact: true }).click();
    await expectAccessible(run.page, "now playing (queue)");
    await run.page.keyboard.press("Escape");
    await run.page.waitForSelector(".win", { timeout: 15_000 });

    await run.page.keyboard.press("Control+k");
    await run.page.keyboard.type("A11y");
    await run.page.waitForSelector(".search-results .result-row", { timeout: 15_000 });
    await expectAccessible(run.page, "search results");
  } finally {
    await run.close();
    rmSync(root, { recursive: true, force: true });
  }
});
