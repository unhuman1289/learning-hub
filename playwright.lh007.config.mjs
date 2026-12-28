import {devices} from '@playwright/test';
import {speakingBase as base} from './playwright.speaking.config.mjs';

const config = {
  ...base,
  testMatch:'lh007.spec.mjs',
  use:{...base.use,reducedMotion:'reduce',serviceWorkers:'block'},
  outputDir:process.env.LH007_ARTIFACTS || '/tmp/lh007-004/browser',
  webServer:base.webServer.map(server=>({...server,cwd:process.env.LH007_DEMO_CWD || server.cwd,env:{...server.env,E2E_LH007:'1'}})),
  projects:[
    {name:'iphone-webkit',use:{...devices['iPhone 13'],defaultBrowserType:'webkit',viewport:{width:360,height:640}}},
    {name:'desktop-chromium',use:{...devices['Desktop Chrome'],viewport:{width:1280,height:800}}},
  ].map((project,index)=>({...project,use:{...project.use,deviceScaleFactor:1,baseURL:base.projects[index].use.baseURL}})),
};

export default config;
