import base from './playwright.speaking-owner.config.mjs';

// "Ghi nhớ thiết bị này" in the profile menu, on fresh local Workers (empty step-up rate limit).
const config={...base,testMatch:'speaking-owner-device.spec.mjs'};
export default config;
