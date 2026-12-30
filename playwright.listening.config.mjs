import config from './playwright.u5.config.mjs';

// One extra WebKit project shares the original server and selects only two WAV controls.
const compare = process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true';
const iphone = config.projects.find(project => project.name === 'iphone-13');
const arm = (project, wavArm) => ({ ...project, metadata: { ...project.metadata, wavArm } });

// Give the listening scenarios fresh demo databases, separate from the U5/U6 run.
const listeningConfig = {
  ...config,
  testMatch: 'listening.spec.mjs',
  projects: compare ? [
    ...config.projects.map(project => project === iphone ? arm(project, 'A') : project),
    { ...arm(iphone, 'B'), name: 'iphone-13-wav-fixed', grep: /plays and seeks in a large WAV with authored rate 0\.[89]\b/ },
  ] : config.projects,
  webServer: config.webServer.map(server => ({ ...server, env: {
    ...server.env, E2E_LISTENING: '1',
    E2E_WAV_FRAMING: compare && server.url === iphone.use.baseURL + '/api/health' ? '1' : '0',
  } })),
};
export default listeningConfig;
