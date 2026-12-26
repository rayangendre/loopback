// Taps, pointer drags, marker drags with undo, and saved rides that reopen after a reload.
import { test, expect } from "@playwright/test";
import { unlock, watch, ready, pickPlace, st, findLoop } from "./helpers.js";

const WALNUT_CREEK = [-122.06187, 37.90207];

test("tap the map to set a start, then find a loop", async ({ page }) => {
  test.setTimeout(300000);
  await unlock(page);
  const problems = watch(page);
  await page.goto("./");
  await ready(page);
  await page.evaluate((ll) => window.__loopback.centerOn(ll, 14), WALNUT_CREEK);
  await expect.poll(async () => page.evaluate(() => window.__loopback.mapLoaded())).toBe(true);
  const at = await page.evaluate((ll) => window.__loopback.project(ll), WALNUT_CREEK);
  const box = await page.locator("#map").boundingBox();
  await page.mouse.click(box.x + at.x, box.y + at.y);
  const menu = page.locator("#map-menu");
  await expect(menu).toBeVisible();
  expect(await menu.innerText()).not.toContain("null");
  const mb = await menu.boundingBox();
  const vp = page.viewportSize();
  expect(mb.y).toBeGreaterThanOrEqual(0);
  expect(mb.x).toBeGreaterThanOrEqual(0);
  expect(mb.y + mb.height).toBeLessThanOrEqual(vp.height);
  expect(mb.x + mb.width).toBeLessThanOrEqual(vp.width);
  await menu.locator("button", { hasText: "Start here" }).click();
  await expect.poll(async () => (await st(page)).start).not.toBeNull();
  const start = (await st(page)).start;
  expect(Math.abs(start.lon - WALNUT_CREEK[0])).toBeLessThan(0.01);
  await findLoop(page);
  expect(problems).toEqual([]);
});

test("drag a pass-through point to reorder it", async ({ page }) => {
  test.setTimeout(300000);
  await unlock(page);
  const problems = watch(page);
  await page.goto("./");
  await ready(page);
  await pickPlace(page, "Walnut Creek", "Start here");
  await expect.poll(async () => (await st(page)).start).not.toBeNull();
  await pickPlace(page, "Danville", "Go through");
  await pickPlace(page, "Lafayette", "Go through");
  await expect.poll(async () => (await st(page)).vias.length).toBe(2);
  const before = (await st(page)).vias;
  // The sticky footer covers the bottom of the sheet, so bring the rows to the middle first.
  await page.locator("#points li").nth(0).locator(".grip").evaluate((el) => el.scrollIntoView({ block: "center" }));
  const grip = await page.locator("#points li").nth(0).locator(".grip").boundingBox();
  const next = await page.locator("#points li").nth(1).boundingBox();
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2, next.y + next.height / 2 + 4, { steps: 12 });
  await page.mouse.up();
  await expect.poll(async () => (await st(page)).vias[0]).toEqual(before[1]);
  expect((await st(page)).vias[1]).toEqual(before[0]);
  expect(problems).toEqual([]);
});

test("drag a start marker, then undo puts it back", async ({ page }) => {
  test.setTimeout(300000);
  await unlock(page);
  const problems = watch(page);
  await page.goto("./");
  await ready(page);
  await pickPlace(page, "Walnut Creek", "Start here");
  await expect.poll(async () => (await st(page)).start).not.toBeNull();
  // Zoom in so a 30 px drag stays within the snap distance of a road.
  const before = (await st(page)).start;
  await page.evaluate((ll) => window.__loopback.centerOn(ll, 15), [before.lon, before.lat]);
  await expect.poll(async () => page.evaluate(() => window.__loopback.mapLoaded())).toBe(true);
  const pin = page.locator(".pin.start");
  await expect(pin).toBeVisible();
  const b = await pin.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 30, b.y + b.height / 2 + 10, { steps: 10 });
  await page.mouse.up();
  // A dropped marker is snapped back to the nearest road. Check that the drop was accepted (the label changes to a near name).
  await expect.poll(async () => (await st(page)).start.label).not.toBe(before.label);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => (await st(page)).start).toEqual(before);
  expect(problems).toEqual([]);
});

test("save a ride, reload, and open it without a search", async ({ page }) => {
  test.setTimeout(400000);
  await unlock(page);
  const problems = watch(page);
  await page.goto("./");
  await ready(page);
  await pickPlace(page, "Walnut Creek", "Start here");
  await expect.poll(async () => (await st(page)).start).not.toBeNull();
  await findLoop(page);
  await page.getByRole("button", { name: "Open ride 1" }).click();
  const name = await page.locator("#detail-name").textContent();
  await page.getByRole("button", { name: "Save ride" }).click();
  await expect(page.locator("#toast")).toContainText("Ride saved");
  await page.reload();
  await ready(page);
  await expect(page.locator("#saved-rides li").filter({ hasText: name })).toBeVisible();
  await page.locator("#saved-rides li").filter({ hasText: name }).getByRole("button", { name: /Open saved ride/ }).click();
  await expect(page.locator("#detail-name")).toHaveText(name);
  await expect(page.locator("#detail .chart")).toBeVisible();
  expect((await st(page)).view).toBe("detail");
  expect(problems).toEqual([]);
});
