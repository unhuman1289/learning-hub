import {speakingBase as base} from './playwright.speaking.config.mjs';

// Real local profile setup and synthetic call traffic on both phone browser engines.
const captionsConfig = {
  ...base,
  use: {...base.use, actionTimeout: 10_000},
  testMatch: 'speaking-captions.spec.mjs',
  webServer: base.webServer.map(server=>({
    ...server,
    env: {...server.env, E2E_SPEAKING_OWNER: '1', E2E_SPEAKING_CAPTIONS: '1'},
  })),
};

export default captionsConfig;
