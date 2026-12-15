import config from './playwright.u5.config.mjs';
const bridge = {...config,testMatch:'request-bridge.spec.mjs',webServer:undefined,timeout:60000,
  outputDir:'private-data/bridge',use:{...config.use,serviceWorkers:'block'}};
export default bridge;
