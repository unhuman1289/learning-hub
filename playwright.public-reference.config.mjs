import config from './playwright.u5.config.mjs';

const ports = [18771, 18772];

// Default reviewed public references: admin-only Tri thức entry on both phones.
const publicReferenceConfig = {
  ...config,
  testMatch: 'public-reference.spec.mjs',
  webServer: config.webServer.map((server, index) => ({
    ...server,
    url: 'http://127.0.0.1:' + ports[index] + '/api/health',
    env: { LEARNING_HUB_DEMO_PORT: String(ports[index]), LEARNING_HUB_DEMO_STATE: '.wrangler/e2e-public-reference-' + ports[index] + '-' + process.pid },
  })),
  projects: config.projects.map((project, index) => ({
    ...project,
    use: { ...project.use, baseURL: 'http://127.0.0.1:' + ports[index] },
  })),
};

export default publicReferenceConfig;
