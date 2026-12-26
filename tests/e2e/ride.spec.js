// The opened ride: overview figures, elevation modes, 3D, flyover and reverse.
import { test, expect } from "@playwright/test";
import { unlock, ready } from "./helpers.js";

test.use({ geolocation: { latitude: 37.9055, longitude: -122.0675 }, permissions: ["geolocation"], hasTouch: true });

test("overview, elevation modes, 3D, flyover and reverse", async ({ page }) => {
  await unlock(page);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("./");
  await ready(page);
  await page.getByRole("button", { name: "Use my location" }).tap();
  await page.getByRole("button", { name: /find rides/i }).tap();
  await expect(page.locator(".card").first()).toBeVisible({ timeout: 40000 });
  await page.getByRole("button", { name: /^Open ride 1/ }).tap();

  await expect(page.locator(".figgrid .fig")).toHaveCount(6);
  expect(await page.locator("#detail").innerText()).not.toMatch(/\b(null|undefined|NaN)\b/);
  const stats = await page.evaluate(() => window.__loopback.state.routes[0].stats);
  expect(stats.trafficLights).toBeGreaterThanOrEqual(0);
  expect(stats.avgMovingMph).toBeGreaterThan(8);
  expect(stats.avgMovingMph).toBeLessThan(22);
  for (const m of ["Grade", "Road type", "Surface", "Plain"]) {
    await page.getByRole("button", { name: m, exact: true }).tap();
    await expect(page.getByRole("button", { name: m, exact: true })).toHaveAttribute("aria-pressed", "true");
  }

  await page.getByRole("button", { name: "3D map" }).tap();
  await expect.poll(() => page.evaluate(() => window.__loopback.pitch())).toBeGreaterThan(50);
  // Mount Diablo's top is 1,173 m; the 3D view stretches heights by 1.4.
  await page.evaluate(() => window.__loopback.centerOn([-121.9142, 37.8816], 12));
  await expect.poll(() => page.evaluate(() => window.__loopback.terrainAt([-121.9142, 37.8816])), { timeout: 20000 }).toBeGreaterThan(1450);
  await page.getByRole("button", { name: "3D map" }).tap();
  await expect.poll(() => page.evaluate(() => window.__loopback.pitch())).toBe(0);

  await page.getByRole("button", { name: "Flyover" }).tap();
  await expect(page.locator("#fly-read")).toContainText(/\d\.\d mi/, { timeout: 15000 });
  await expect(page.locator("#sheet")).toBeHidden();
  await page.getByRole("button", { name: "Stop" }).tap();
  await expect(page.locator("#sheet")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__loopback.is3D())).toBe(false);

  const before = await page.evaluate(() => window.__loopback.state.routes[0].distM);
  await page.getByRole("button", { name: "Reverse" }).tap();
  await expect(page.locator("#detail-name")).toContainText("reversed", { timeout: 15000 });
  const after = await page.evaluate(() => { const r = window.__loopback.state.routes[0]; return [r.distM, r.oneWayViolations]; });
  expect(after[1]).toBe(0);
  expect(Math.abs(after[0] - before) / before).toBeLessThan(0.25);
  expect(errors).toEqual([]);
});
