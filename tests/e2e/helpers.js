
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const gate = JSON.parse(readFileSync(fileURLToPath(new URL("../../gate.json", import.meta.url)), "utf8"));

export async function unlock(page) {
  await page.addInitScript((hash) => { localStorage.setItem("loopback:gate", hash); }, gate.hash);
}

export function watch(page) {
  const problems = [];
  page.on("console", (m) => { if (m.type() === "error" && !/ERR_ABORTED|Failed to load resource/.test(m.text())) problems.push("console: " + m.text()); });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("response", (r) => { if (r.status() >= 400) problems.push("HTTP " + r.status() + " " + r.url()); });
  page.on("requestfailed", (r) => { const why = r.failure() ? r.failure().errorText : ""; if (why !== "net::ERR_ABORTED") problems.push("failed: " + r.url() + " " + why); });
  return problems;
}

export async function ready(page) {
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false, null, { timeout: 240000 });
}

export async function pickPlace(page, query, button) {
  await page.fill("#place-q", query);
  await page.press("#place-q", "Enter");
  const row = page.locator(".place-results li").filter({ hasText: query }).first();
  await expect(row).toBeVisible({ timeout: 20000 });
  await row.getByRole("button", { name: button }).click();
}

export async function st(page) {
  return page.evaluate(() => {
    const s = window.__loopback.state;
    return { start: s.start, end: s.end, vias: s.vias, routes: s.routes.length, finding: s.finding, view: s.view, findMsg: s.findMsg, resultsNote: s.resultsNote, savedRides: s.savedRides.length };
  });
}

export async function findLoop(page) {
  await page.getByRole("button", { name: "Find rides" }).click();
  await expect.poll(async () => (await st(page)).finding, { timeout: 240000 }).toBe(false);
  expect((await st(page)).routes).toBeGreaterThan(0);
}
