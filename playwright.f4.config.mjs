import base from './playwright.u5.config.mjs';
const config = {
  ...base,
  testMatch: ['f4-submit.spec.mjs', 'f4-a1-reliability.spec.mjs'],
  webServer: base.webServer.map(server => ({ ...server, env: { ...server.env, E2E_ASSESSMENT: '1' } })),
};
export default config;
