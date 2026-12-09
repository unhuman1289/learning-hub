import { defineConfig, devices } from "@playwright/test";

const baseURL = "http://127.0.0.1:4783";
export default defineConfig({
  testDir: "./tests/local-speaking",
  testMatch: "local-speaking.spec.mjs",
  outputDir: "./.wrangler/local-speaking-test-results",
  use: { baseURL },
  webServer: {
    command: "node --experimental-strip-types tests/local-speaking/local-speaking-server.mjs",
    url: baseURL + "/ready",
  },
  projects: [
    { name: "iphone-webkit", use: { ...devices["iPhone 13"], defaultBrowserType: "webkit" } },
    { name: "desktop-chromium", use: { ...devices["Desktop Chrome"] } },
  ],
});
