import goalConfig from './playwright.goal.config.mjs';

const sourceScopeConfig = {
  ...goalConfig,
  testMatch:'source-scope.spec.mjs',
};

export default sourceScopeConfig;
