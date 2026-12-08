import config from './playwright.u5.config.mjs';

const languageConfig = {
  ...config,
  testMatch:'language-assignment.spec.mjs',
  use:{...config.use,serviceWorkers:'block'},
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_LANGUAGE_ASSIGNMENTS:'1'}})),
};
export default languageConfig;
