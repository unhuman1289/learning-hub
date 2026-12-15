import { devices } from '@playwright/test';
import config from './playwright.config.mjs';

const port = process.env.LEARN_PROFILE_PORT ?? '5299';
const baseURL = 'http://localhost:' + port;
const state = '.wrangler/e2e-profile-' + process.pid;
const learnProfileConfig = {
  ...config,
  testMatch: 'learn-profile.spec.mjs',
  projects: [
    { name: 'iphone-13', use: { ...devices['iPhone 13'], viewport: { width: 320, height: 700 }, deviceScaleFactor: 1 } },
    { name: 'pixel-7', use: { ...devices['Pixel 7'], viewport: { width: 360, height: 780 }, deviceScaleFactor: 1 } },
  ]
    .map(project => ({ ...project, use: { ...project.use, baseURL, serviceWorkers: 'block' } })),
  webServer: {
    command: 'npm run dev:fresh && node tests/e2e/demo-worker.mjs',
    env: { LEARNING_HUB_DEMO_PORT: port, LEARNING_HUB_DEMO_STATE: state, E2E_LEARN_PROFILE: '1', E2E_LANGUAGE_ASSIGNMENTS: '1', E2E_OFFLINE_AMBIENT: '1' },
    url: 'http://127.0.0.1:' + port + '/api/health',
    timeout: 240_000,
  },
};

export default learnProfileConfig;
