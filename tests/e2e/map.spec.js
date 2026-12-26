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
