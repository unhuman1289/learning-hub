import base from './playwright.speaking-owner.config.mjs';

// Pre-call Safari → Mail → Safari round trip for the owner pilot, on fresh local Workers (empty step-up rate limit).
const config={...base,testMatch:'speaking-owner-mail.spec.mjs'};
export default config;
