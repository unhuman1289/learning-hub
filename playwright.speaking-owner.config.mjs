import base from './playwright.speaking.config.mjs';

// Owner-only Speaking pilot on the real local Worker: synthetic Live provider, fake mic and peer, no network.
const config={
  ...base,
  testMatch:'speaking-owner.spec.mjs',
  webServer:base.webServer.map(server=>({...server,env:{...server.env,E2E_SPEAKING_OWNER:'1'}})),
};
export default config;
