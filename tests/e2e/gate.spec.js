// The access gate: nothing about the app loads before a code is accepted.
import { test, expect } from "@playwright/test";

test("the gate blocks the app without a code", async ({ page }) => {
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto("./");
  await expect(page.locator("#gate")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  await page.waitForTimeout(2500);
  const leaked = requests.filter((u) => /\/data\/|\/engine\/|\/src\/app\.js|basemap|maplibre-gl\.mjs/.test(u));
  expect(leaked, "nothing from the app should load before unlock").toEqual([]);
});

test("a wrong code is refused and says so", async ({ page }) => {
  await page.goto("./");
  await page.fill("#code", "definitely-not-the-code");
  await page.locator("#gate form button[type=submit]").click();
  await expect(page.locator("#gate-error")).not.toBeEmpty();
  await expect(page.locator("#app")).toBeHidden();
});
