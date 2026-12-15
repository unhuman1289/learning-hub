import config from './playwright.u5.config.mjs';

const transferOwner = process.env.E2E_TRANSFER_OWNER === '1';

const goalConfig = {
  ...config,
  testMatch:transferOwner?'transfer-owner.spec.mjs':'unified-assignment.spec.mjs',
  use:{...config.use,serviceWorkers:'block'},
  projects:config.projects.map(project=>({...project,use:{...project.use,
    baseURL:project.use.baseURL.replace('127.0.0.1','localhost'),
  }})),
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_GOAL_ASSIGNMENT:'1',
    ...(transferOwner ? {E2E_SPEAKING:'1',E2E_SPEAKING_OWNER:'1',E2E_LANGUAGE_ASSIGNMENTS:'1'} : {})}})),
};

export default goalConfig;
