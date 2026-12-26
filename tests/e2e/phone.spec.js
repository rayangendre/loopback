// Small phone screen: a tap made while the roads load still counts, and the map zooms out to the whole ride.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const { hash } = JSON.parse(readFileSync(new URL("../../gate.json", import.meta.url), "utf8"));

test.use({ hasTouch: true, viewport: { width: 393, height: 659 }, geolocation: { latitude: 37.9055, longitude: -122.0675 }, permissions: ["geolocation"] });

test("early location tap is kept, and the ride fits above the sheet", async ({ page }) => {
  await page.addInitScript((h) => localStorage.setItem("loopback:gate", h), hash);
  await page.route("**/data/graph.bin.gz", async (route) => { await new Promise((r) => setTimeout(r, 2000)); await route.continue(); });
  await page.goto("./");
  await page.getByRole("button", { name: "Use my location" }).tap();
  await page.getByRole("button", { name: /find rides/i }).tap();
  await expect(page.locator(".card")).toHaveCount(3, { timeout: 30000 });
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => window.__loopback.zoom())).toBeLessThan(12.5);
  await page.getByRole("button", { name: "Open ride 1" }).tap();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.getElementById("sheet").scrollTop)).toBe(0);
});

test("tap the map: the menu stays on screen and sets the start", async ({ page }) => {
  await page.addInitScript((h) => localStorage.setItem("loopback:gate", h), hash);
  await page.goto("./");
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false);
  await page.evaluate(() => window.__loopback.centerOn([-122.0675, 37.9055], 14));
  // Near the top edge, the middle, and the left edge of the visible map.
  for (const [x, y] of [[200, 60], [200, 130], [12, 130]]) {
    await page.touchscreen.tap(x, y);
    const menu = page.locator("#map-menu");
    await expect(menu).toBeVisible();
    expect(await menu.innerText()).not.toContain("null");
    const b = await menu.boundingBox();
    expect(b.x).toBeGreaterThanOrEqual(0);
    expect(b.y).toBeGreaterThanOrEqual(0);
    expect(b.x + b.width).toBeLessThanOrEqual(393);
    expect(b.y + b.height).toBeLessThanOrEqual(659);
    await menu.getByRole("button", { name: "Cancel" }).tap();
    await expect(menu).toBeHidden();
  }
  await page.touchscreen.tap(200, 130);
  await page.locator("#map-menu").getByRole("button", { name: "Start here" }).tap();
  await expect.poll(() => page.evaluate(() => window.__loopback.state.start)).not.toBeNull();
  await page.getByRole("button", { name: /find rides/i }).tap();
  await expect(page.locator(".card").first()).toBeVisible({ timeout: 30000 });
});
