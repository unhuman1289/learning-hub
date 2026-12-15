import config from './playwright.u5.config.mjs';

const goalConfig = {
  ...config,
  testMatch:process.env.E2E_TRANSFER_OWNER==='1'?'transfer-owner.spec.mjs':'unified-assignment.spec.mjs',
  use:{...config.use,serviceWorkers:'block'},
  projects:config.projects.map(project=>({...project,use:{...project.use,
    baseURL:project.use.baseURL.replace('127.0.0.1','localhost'),
  }})),
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_GOAL_ASSIGNMENT:'1'}})),
};

export default goalConfig;
