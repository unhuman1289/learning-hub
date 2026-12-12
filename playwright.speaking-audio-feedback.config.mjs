import base from './playwright.speaking-owner.config.mjs';

// Trial pronunciation feedback on fresh local Workers with the switch naming demo-adult. Fake mic, peer and
// synthetic Live room; the feedback request is answered inside the browser, so nothing leaves the machine.
const config={...base,testMatch:'speaking-audio-feedback.spec.mjs',
  webServer:base.webServer.map(entry=>({...entry,env:{...entry.env,E2E_SPEAKING_AUDIO_FEEDBACK:'1'}}))};
export default config;
