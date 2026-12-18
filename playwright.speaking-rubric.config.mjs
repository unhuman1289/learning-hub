import base from './playwright.speaking-captions.config.mjs';

const config = {
  ...base,
  testMatch:'speaking-rubric.spec.mjs',
  outputDir:'private-data/playwright/speaking-rubric',
  webServer:base.webServer.map(server=>({
    ...server,env:{...server.env,E2E_SPEAKING_RUBRIC:'1'},
  })),
};
export default config;
