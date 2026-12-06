import config from './playwright.language.config.mjs';

const speakingConfig={
  ...config,
  testMatch:'speaking-practice.spec.mjs',
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_SPEAKING:'1'}})),
};
export default speakingConfig;
