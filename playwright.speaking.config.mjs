import config from './playwright.language.config.mjs';

export const speakingBase={
  ...config,
  testMatch:['speaking-practice.spec.mjs','monthly-bot.e2e.mjs'],
  use:{...config.use,serviceWorkers:'block'},
  webServer:config.webServer.map(server=>({...server,env:{...server.env,E2E_SPEAKING:'1'}})),
};
// Keep the app's three-call household limit intact. Run each locale on a
// separate local fixture so both test the saved result and the refusal at cap.
const servers=speakingBase.webServer;
const mandarin=servers.map(server=>{
  const url=new URL(server.url);
  url.port=String(Number(url.port)+servers.length);
  return {...server,url:url.href,env:{...server.env,LEARNING_HUB_DEMO_PORT:url.port,
    LEARNING_HUB_DEMO_STATE:'.wrangler/e2e-'+url.port+'-'+process.pid}};
});
const practiceConfig={
  ...speakingBase,
  webServer:[...servers,...mandarin].map(server=>({...server,env:{
    ...server.env,E2E_SPEAKING_OWNER:'1',E2E_SPEAKING_PRACTICE:'1',
  }})),
};
export default practiceConfig;
