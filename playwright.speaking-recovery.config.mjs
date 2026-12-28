import {speakingBase as base} from './playwright.speaking.config.mjs';

const config={
  ...base,
  testMatch:'speaking-recovery.spec.mjs',
  webServer:base.webServer.map(server=>({...server,env:{
    ...server.env,E2E_SPEAKING_OWNER:'1',E2E_SPEAKING_EXPIRED:'1',
  }})),
};
export default config;
