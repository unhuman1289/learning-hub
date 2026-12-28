import {devices} from '@playwright/test';
import {speakingBase as base} from './playwright.speaking.config.mjs';

// WebRTC link-state regressions on a phone (WebKit) and a desktop (Chromium) viewport, with a fake peer only.
const config={
  ...base,
  testMatch:'speaking-link.spec.mjs',
  projects:[
    {name:'iphone-webkit',use:{...devices['iPhone 13'],defaultBrowserType:'webkit',viewport:{width:390,height:844}}},
    {name:'desktop-chromium',use:{...devices['Desktop Chrome'],viewport:{width:1280,height:800}}},
  ].map((project,index)=>({...project,use:{...project.use,deviceScaleFactor:1,baseURL:base.projects[index].use.baseURL}})),
};
export default config;
