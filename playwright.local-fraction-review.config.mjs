import base from './playwright.notebook-memory.config.mjs';

const config = {
  ...base, testMatch:'local-fraction-review.spec.mjs',
  webServer:{...base.webServer,env:{
    ...base.webServer.env,E2E_SPEAKING:'0',E2E_SPEAKING_OWNER:'0',E2E_TRANSFER_OWNER:'0',
    E2E_NOTEBOOK_MEMORY_EVIDENCE:'0',E2E_CHILD_FRACTIONS:'1',
  }},
};
export default config;
