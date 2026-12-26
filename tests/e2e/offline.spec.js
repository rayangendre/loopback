// Offline: unlock once, let the service worker take over, save the map, go offline, reload, route, and draw the map.
import { test, expect } from "@playwright/test";
import { unlock, watch, ready, pickPlace, st, findLoop } from "./helpers.js";

test("save the map, go offline, reload, find a ride, and draw the map", async ({ page, context }) => {
  test.setTimeout(600000);
  await unlock(page);
  const problems = watch(page);
  await page.goto("./");
  await ready(page);

  // The service worker must control this page before the offline reload can work.
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) {
    await page.reload();
    await ready(page);
  }
  await expect.poll(async () => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 60000 }).toBe(true);

  // Save the map, only after asking.
  await page.locator("#open-settings").click();
  await page.locator("#offline-start").click();
  await expect(page.locator("#offline-confirm")).toBeVisible();
  await page.locator("#offline-go").click();
  await expect(page.locator("#offline-status")).toContainText("Saved on this device", { timeout: 420000 });
  await page.locator("#close-settings").click();

  await context.setOffline(true);
  await page.reload();
  await ready(page);
  await expect(page.locator("#app")).toBeVisible();

  await expect.poll(async () => page.evaluate(() => window.__loopback.mapLoaded()), { timeout: 120000 }).toBe(true);
  await expect(page.locator(".maplibregl-canvas")).toBeVisible();

  await pickPlace(page, "Walnut Creek", "Start here");
  await expect.poll(async () => (await st(page)).start).not.toBeNull();
  await pickPlace(page, "Danville", "Go through");
  await expect.poll(async () => (await st(page)).vias.length).toBe(1);
  await findLoop(page);

  expect(problems, "no page errors while offline").toEqual([]);
});
