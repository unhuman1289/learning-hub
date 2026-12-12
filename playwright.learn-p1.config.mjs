import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'learn-p1.spec.mjs',
  outputDir: 'private-data/playwright/learn-p1',
  use: { hasTouch: true, serviceWorkers: 'block', reducedMotion: 'reduce' },
  projects: [
    { name: 'webkit', use: { browserName: 'webkit' } },
    { name: 'chromium', use: { browserName: 'chromium' } },
  ],
});
