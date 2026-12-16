import base from './playwright.local-fraction-review.config.mjs';

const config = {
  ...base, testMatch:'local-fraction-consent.spec.mjs',
  webServer:{...base.webServer,env:{
    ...base.webServer.env,E2E_SPEAKING:'1',E2E_SPEAKING_OWNER:'1',
    E2E_LANGUAGE_ASSIGNMENTS:'1',E2E_NOTEBOOK_VISUAL:'1',E2E_CHILD_FRACTIONS_GRANT:'1',
  }},
};
export default config;
