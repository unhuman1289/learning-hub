import base from './playwright.u5.config.mjs';

// The resume cases need the original demo desk and its initial lesson state.
const config = { ...base, testMatch: 'resume-lesson.spec.mjs' };
export default config;
