import config from './playwright.u5.config.mjs';

const journeyConfig = {
  ...config,
  testMatch:'language-journey.spec.mjs',
  use:{...config.use,serviceWorkers:'block'},
  webServer:config.webServer.map(server=>({
    ...server,env:{...server.env,E2E_JOURNEY:'1',E2E_SPEAKING:'0',E2E_AI_CONTROLS:'0'},
  })),
};

export default journeyConfig;
