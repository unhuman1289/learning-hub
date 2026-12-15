import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.NOTEBOOK_PORT ?? 39258);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["notebook-shell.spec.mjs", "notebook-visual.spec.mjs"],
  outputDir: "private-data/playwright-notebook",
  workers: 1,
  use: {baseURL, reducedMotion:"reduce", serviceWorkers:"block"},
  projects: [
    {name:"chrome-android", use:{...devices["Pixel 7"]}},
    {name:"safari-iphone", use:{...devices["iPhone 13"]}},
  ],
  webServer: process.env.NOTEBOOK_EXTERNAL_SERVER ? undefined : {
    command:"npm run dev:setup && npm run dev:seed && node tests/e2e/demo-worker.mjs",
    env:{
      LEARNING_HUB_DEMO_PORT:String(port), LEARNING_HUB_DEMO_STATE:`.wrangler/e2e-notebook-${process.pid}`,
      E2E_AI_CONTROLS:"1", E2E_NOTEBOOK_VISUAL:"1", E2E_LANGUAGE_ASSIGNMENTS:"1", E2E_JOURNEY:"1", E2E_OFFLINE_AMBIENT:"1",
    },
    url:baseURL + "/api/health",
    timeout:180_000,
  },
});
