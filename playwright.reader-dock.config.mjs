import base from './playwright.u5.config.mjs';

const config = {
  ...base,
  testMatch: 'reader-dock.spec.mjs',
  use: { ...base.use, actionTimeout: 10_000, serviceWorkers: 'block', reducedMotion: 'reduce' },
  webServer: base.webServer.map(server => ({
    ...server,
    env: { ...server.env, E2E_PHOTO: '1', E2E_READER_DOCK: '1', E2E_OFFLINE_AMBIENT: '1' },
  })),
};

export default config;
