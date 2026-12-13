// Glowsmith end-to-end tests: real server + virtual controllers + mock Home
// Assistant, headless Chromium. `npm test` runs everything (incl. the 10 min
// soak; SOAK_MIN=2 shortens it). See README.md in this folder.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./specs",
  outputDir: "./out/test-results",
  globalSetup: "./lib/global-setup.js",
  globalTeardown: "./lib/global-teardown.js",
  workers: 1,                // one shared stack; perf numbers need a quiet machine
  fullyParallel: false,
  retries: 0,                // flaky tests get fixed, not retried
  timeout: 120000,
  expect: { timeout: 10000 },
  reporter: [["list"], ["./lib/summary-reporter.js"]],
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1280, height: 900 },
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    actionTimeout: 15000,
  },
});
