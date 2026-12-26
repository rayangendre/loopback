// The map: a tap offers the route roles, Cancel closes the menu, and the attribution is always visible.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const gate = JSON.parse(readFileSync(fileURLToPath(new URL("../../gate.json", import.meta.url)), "utf8"));

test("a tap on the map offers the route roles, and Cancel closes them", async ({ page }) => {
  await page.addInitScript((hash) => { localStorage.setItem("loopback:gate", hash); }, gate.hash);
  await page.goto("./");
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false, null, { timeout: 240000 });

  const box = await page.locator("#map").boundingBox();
  // Tap in the top part of the map, which stays clear of the bottom sheet on a phone.
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.2);
  const menu = page.locator("#map-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: "Start here" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Go through here" })).toBeVisible();
  await menu.getByRole("button", { name: "Cancel" }).click();
  await expect(menu).toBeHidden();
});

test("the map attribution names OpenStreetMap with its copyright link, and stays on screen", async ({ page }) => {
  await page.addInitScript((hash) => { localStorage.setItem("loopback:gate", hash); }, gate.hash);
  await page.goto("./");
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false, null, { timeout: 240000 });
  const attrib = page.locator(".maplibregl-ctrl-attrib");
  await expect(attrib).toBeVisible();
  const link = attrib.locator('a[href="https://www.openstreetmap.org/copyright"]');
  await expect(link).toHaveCount(1);
  const box = await attrib.boundingBox();
  const viewport = page.viewportSize();
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
});

test("dragging moves the map as far as the pointer, and a backdrop covers land outside the region", async ({ page }) => {
  await page.addInitScript((hash) => { localStorage.setItem("loopback:gate", hash); }, gate.hash);
  await page.goto("./");
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false, null, { timeout: 240000 });
  const backdrop = await page.request.get("./data/backdrop.pmtiles");
  expect(backdrop.ok()).toBe(true);
  // Sacramento is outside the detailed map.
  const spot = [-121.49, 38.58];
  await page.evaluate((ll) => window.__loopback.centerOn(ll, 10), spot);
  await expect.poll(() => page.evaluate(() => window.__loopback.mapLoaded()), { timeout: 30000 }).toBe(true);
  const box = await page.locator("#map").boundingBox();
  const before = await page.evaluate((ll) => window.__loopback.project(ll), spot);
  const x = box.x + box.width * 0.5, y = box.y + box.height * 0.2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 120, y + 40, { steps: 12 });
  await page.waitForTimeout(300);
  const after = await page.evaluate((ll) => window.__loopback.project(ll), spot);
  await page.mouse.up();
  expect(Math.abs(after.x - before.x + 120)).toBeLessThan(8);
  expect(Math.abs(after.y - before.y - 40)).toBeLessThan(8);
});
