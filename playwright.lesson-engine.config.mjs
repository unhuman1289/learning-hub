import config from './playwright.goal.config.mjs';

const lessonEngineConfig = {
  ...config,
  testMatch:'lesson-engine.spec.mjs',
  use:{...config.use,actionTimeout:12_000,navigationTimeout:20_000},
  webServer:config.webServer.map(server=>({
    ...server, env:{...server.env,E2E_LESSON_ENGINE:'1',E2E_OFFLINE_AMBIENT:'1'},
  })),
};

export default lessonEngineConfig;
