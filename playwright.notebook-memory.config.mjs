import base from './playwright.learn-profile.config.mjs';

export default {
  ...base,
  testMatch:['notebook-memory.spec.mjs','notebook-ribbon-receipt.spec.mjs'],
  webServer:{...base.webServer,env:{
    ...base.webServer.env,E2E_LEARN_PROFILE:'0',E2E_SPEAKING:'1',E2E_SPEAKING_OWNER:'1',E2E_TRANSFER_OWNER:'1',E2E_NOTEBOOK_MEMORY_EVIDENCE:'1',
  }},
};
