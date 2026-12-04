import { expect, test } from "@playwright/test";
import { expectHealthy, launchZylph } from "./helpers";

/**
 * Renderer hardening: the window only ever shows the app, and
 * popups are denied in-app. These are the guarantees that keep a music library from becoming
 * a browser.
 */

test("window.open is denied in-app and the shell keeps working", async () => {
  const run = await launchZylph();
  try {
    const denied = await run.page.evaluate(() => window.open("https://example.com/") === null);
    expect(denied, "window.open is denied").toBe(true);
    expect(run.app.windows(), "no extra app windows").toHaveLength(1);
    await run.page.waitForSelector(".win", { timeout: 10_000 });
    expectHealthy(run);
  } finally {
    await run.close();
  }
});

test("the window cannot navigate away from the app", async () => {
  const run = await launchZylph();
  try {
    // Read the URL from the Electron side: a blocked navigation never settles in the page
    // session, so Playwright's own URL tracking would wait forever on it.
    const urlOf = () =>
      run.app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]?.webContents.getURL() ?? "",
      );
    const origin = await urlOf();
    expect(origin).toContain("index.html");

    await run.page.evaluate(() => {
      window.location.href = "https://example.com/";
    });
    await run.page.waitForTimeout(800);

    expect(await urlOf(), "in-place navigation is blocked").toBe(origin);
  } finally {
    await run.close();
  }
});
