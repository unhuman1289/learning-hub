import { defineConfig, devices } from '@playwright/test';

const first = Number(process.env.DECLARATION_E2E_PORT || 5446);
const targets = [[first, 'iPhone 13', 'webkit'], [first + 1, 'Pixel 7', 'chromium']];

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'speaking-declaration.spec.mjs',
  outputDir: 'private-data/speaking-declaration-playwright',
  timeout: 45_000,
  workers: 1,
  use: { screenshot: 'off', trace: 'off', video: 'off' },
  webServer: targets.map(([port]) => ({
    command: 'npm run dev:setup && npm run dev:seed && node tests/e2e/demo-worker.mjs',
    env: { LEARNING_HUB_DEMO_PORT: String(port), LEARNING_HUB_DEMO_STATE: '.wrangler/e2e-declaration-' + port + '-' + process.pid, E2E_SPEAKING: '0' },
    url: 'http://127.0.0.1:' + port + '/api/health',
    timeout: 90_000,
  })),
  projects: targets.map(([port, device, browserName]) => ({
    name: device,
    use: { ...devices[device], browserName, baseURL: 'http://127.0.0.1:' + port },
  })),
});
