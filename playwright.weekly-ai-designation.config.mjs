import base from './playwright.learn-profile.config.mjs';

export default {
  ...base, testMatch:'weekly-ai-designation.spec.mjs',
  webServer:{...base.webServer,env:{
    ...base.webServer.env,E2E_LEARN_PROFILE:'0',E2E_WEEKLY_AI_DESIGNATION:'1',
  }},
};
