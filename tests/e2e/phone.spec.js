// Small phone screen: a tap made while the roads load still counts, and the map zooms out to the whole ride.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const { hash } = JSON.parse(readFileSync(new URL("../../gate.json", import.meta.url), "utf8"));

test.use({ viewport: { width: 393, height: 659 }, geolocation: { latitude: 37.9055, longitude: -122.0675 }, permissions: ["geolocation"] });

test("early location tap is kept, and the ride fits above the sheet", async ({ page }) => {
  await page.addInitScript((h) => localStorage.setItem("loopback:gate", h), hash);
  await page.route("**/data/graph.bin.gz", async (route) => { await new Promise((r) => setTimeout(r, 2000)); await route.continue(); });
  await page.goto("./");
  await page.getByText("Use my location").click();
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.start, null, { timeout: 20000 });
  await page.getByRole("button", { name: /find rides/i }).click();
  await expect(page.locator(".card")).toHaveCount(3, { timeout: 30000 });
  await page.waitForTimeout(1200);
  expect(await page.evaluate(() => window.__loopback.zoom())).toBeLessThan(12.5);
  await page.getByRole("button", { name: "Open ride 1" }).click();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.getElementById("sheet").scrollTop)).toBe(0);
});
