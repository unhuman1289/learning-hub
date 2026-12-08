import config from './playwright.u5.config.mjs';

const goalConfig = {
  ...config,
  testMatch:'unified-assignment.spec.mjs',
  use:{...config.use,serviceWorkers:'block'},
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_GOAL_ASSIGNMENT:'1'}})),
};

export default goalConfig;
