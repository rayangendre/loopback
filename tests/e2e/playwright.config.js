// Playwright config for the Loopback e2e suite. Two viewports: phone and desktop.
import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.PORT || 4173);
const BASE = "http://127.0.0.1:" + PORT + "/loopback/";
const SERVER = fileURLToPath(new URL("./server.js", import.meta.url));

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.js",
  timeout: 240000,
  expect: { timeout: 15000 },
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  use: {
    baseURL: BASE,
    trace: "off",
    screenshot: "off",
  },
  webServer: {
    command: "node " + SERVER,
    url: BASE,
    reuseExistingServer: true,
    timeout: 30000,
    env: { PORT: String(PORT) },
  },
  projects: [
    {
      name: "phone",
      use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    },
    {
      name: "desktop",
      use: { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
    },
    {
      // A shorter phone, in WebKit (Safari's engine), so the sheet has to fit without scrolling.
      // Touch only: Playwright's WebKit mouse can land in the wrong place, and iPhones have no mouse.
      name: "webkit-small",
      testMatch: ["phone.spec.js", "ride.spec.js"],
      use: { browserName: "webkit", viewport: { width: 393, height: 659 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
    },
  ],
});
