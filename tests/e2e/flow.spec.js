// Phase 3 flow: start, add two points, reorder, remove one, find rides, open a ride.
// Runs at 390x844 (phone) and 1280x800 (desktop) through the playwright.config projects.
import { test, expect } from "@playwright/test";
import { readFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const gate = JSON.parse(readFileSync(fileURLToPath(new URL("../../gate.json", import.meta.url)), "utf8"));
const SHOTS = process.env.SHOTS_DIR || "/private/tmp/claude-501/s/867850850971/scratchpad/shots";
mkdirSync(SHOTS, { recursive: true });

async function unlock(page) {
  await page.addInitScript((hash) => { localStorage.setItem("loopback:gate", hash); }, gate.hash);
}

function watch(page) {
  const problems = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push("console: " + m.text()); });
  page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
  page.on("response", (r) => { if (r.status() >= 400) problems.push("HTTP " + r.status() + " " + r.url()); });
  // MapLibre cancels tile reads it no longer needs (ERR_ABORTED). That is normal, so it is not counted.
  page.on("requestfailed", (r) => { const why = r.failure() ? r.failure().errorText : ""; if (why !== "net::ERR_ABORTED") problems.push("failed: " + r.url() + " " + why); });
  return problems;
}

async function ready(page) {
  await page.waitForFunction(() => window.__loopback && window.__loopback.state.loading === false, null, { timeout: 240000 });
}

/** Search a place by name and pick one of its buttons ("Start here", "Go through", "End here"). */
async function pickPlace(page, query, button) {
  await page.fill("#place-q", query);
  await page.press("#place-q", "Enter");
  // Wait for the rows of this query, not an earlier one.
  const row = page.locator(".place-results li").filter({ hasText: query }).first();
  await expect(row).toBeVisible({ timeout: 20000 });
  await row.getByRole("button", { name: button }).click();
}

async function state(page) {
  return page.evaluate(() => {
    const s = window.__loopback.state;
    return {
      start: s.start, end: s.end, vias: s.vias, routes: s.routes.length, finding: s.finding,
      view: s.view, findMsg: s.findMsg, resultsNote: s.resultsNote, activeId: s.activeId,
    };
  });
}

async function attributionOk(page) {
  const attrib = page.locator(".maplibregl-ctrl-attrib");
  await expect(attrib).toBeVisible();
  await expect(attrib).toContainText("OpenStreetMap");
  await expect(attrib.locator('a[href="https://www.openstreetmap.org/copyright"]')).toHaveCount(1);
  await expect(attrib).toContainText("Protomaps");
}

for (const shape of [
  { id: "loop", label: "Loop", end: false },
  { id: "outback", label: "Out and back", end: false },
  { id: "oneway", label: "One way", end: true },
]) {
  test("shape " + shape.id + ": start, two points, reorder, remove, find, open", async ({ page }, info) => {
    test.setTimeout(420000);
    await unlock(page);
    const problems = watch(page);
    await page.goto("./");
    await ready(page);
    await attributionOk(page);

    await page.getByLabel(shape.label, { exact: true }).check({ force: true });
    if (shape.id === "loop") await expect(page.locator("#step-dest-wrap")).toBeHidden();
    if (shape.end) await expect(page.locator("#step-dest-wrap")).toBeVisible();

    await pickPlace(page, "Walnut Creek", "Start here");
    await expect.poll(async () => (await state(page)).start).not.toBeNull();

    await pickPlace(page, "Danville", "Go through");
    await pickPlace(page, "Lafayette", "Go through");
    await expect.poll(async () => (await state(page)).vias.length).toBe(2);
    const before = (await state(page)).vias;
    await page.locator("#points li").nth(1).getByRole("button", { name: "Move point 2 up" }).click();
    const reordered = (await state(page)).vias;
    expect(reordered[0]).toEqual(before[1]);
    expect(reordered[1]).toEqual(before[0]);

    await page.locator("#points li").nth(0).getByRole("button", { name: "Remove pass-through point 1" }).click();
    await expect.poll(async () => (await state(page)).vias.length).toBe(1);

    if (shape.end) {
      await pickPlace(page, "Concord", "End here");
      await expect.poll(async () => (await state(page)).end).not.toBeNull();
    }

    await page.screenshot({ path: SHOTS + "/" + info.project.name + "-" + shape.id + "-form.png" });

    await page.getByRole("button", { name: "Find rides" }).click();
    // The page must stay responsive while the search runs.
    const t0 = Date.now();
    await page.evaluate(() => 1 + 1);
    expect(Date.now() - t0).toBeLessThan(1500);
    await expect.poll(async () => (await state(page)).finding, { timeout: 240000 }).toBe(false);

    const s = await state(page);
    expect(s.routes, "rides found for " + shape.id + ": " + (s.resultsNote || s.findMsg)).toBeGreaterThan(0);
    await expect(page.locator("#cards .card").first()).toBeVisible();
    await page.screenshot({ path: SHOTS + "/" + info.project.name + "-" + shape.id + "-results.png" });

    await page.getByRole("button", { name: "Open ride 1" }).click();
    await expect(page.locator("#detail-name")).toBeVisible();
    await expect(page.locator("#detail .chart")).toBeVisible();
    await page.screenshot({ path: SHOTS + "/" + info.project.name + "-" + shape.id + "-detail.png" });

    expect(problems, "console errors and HTTP errors").toEqual([]);
  });
}
