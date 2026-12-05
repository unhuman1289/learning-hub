import base from './playwright.u5.config.mjs';
const config = { ...base, testMatch: ['f4-submit.spec.mjs', 'f4-a1-reliability.spec.mjs'] };
export default config;
