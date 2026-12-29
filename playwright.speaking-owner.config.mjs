import {devices} from '@playwright/test';
import {speakingBase as base} from './playwright.speaking.config.mjs';

// Owner-only Speaking pilot on the real local Worker: synthetic Live provider, fake mic and peer, no network.
// Phone (WebKit and Chromium, from the base config) plus a desktop Chrome window, each on its own fresh Worker.
const [server]=base.webServer;
const port=Number(new URL(server.url).port)+2;
const config={
  ...base,
  testMatch:'speaking-owner.spec.mjs',
  webServer:[...base.webServer,{...server,url:'http://127.0.0.1:'+port+'/api/health',
    env:{...server.env,LEARNING_HUB_DEMO_PORT:String(port),LEARNING_HUB_DEMO_STATE:'.wrangler/e2e-'+port+'-'+process.pid}}]
    .map(entry=>({...entry,env:{...entry.env,E2E_SPEAKING_OWNER:'1'}})),
  projects:[...base.projects,{name:'desktop-chrome',use:{...devices['Desktop Chrome'],viewport:{width:1280,height:800},
    trace:'off',baseURL:'http://127.0.0.1:'+port}}],
};
export default config;
