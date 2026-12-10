import goalConfig from './playwright.goal.config.mjs';

const listeningDefaultConfig = {
  ...goalConfig,
  testMatch:'listening-default.spec.mjs',
  webServer:goalConfig.webServer.map(server=>({...server,env:{...server.env,E2E_LISTEN_DEFAULT:'1'}})),
};

export default listeningDefaultConfig;
