const base = process.argv[2];
if (!base) throw new Error('Pass a local Worker URL, for example http://127.0.0.1:5273.');
const url = new URL(base);
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('This pre-open security smoke is limited to loopback.');

async function request(path, options) {
  return fetch(new URL(path, url), { redirect: 'manual', ...options });
}
const health = await request('/api/health');
const body = await health.json();
if (health.status !== 200 || body.status !== 'ok' || body.environment !== 'local' || body.d1 !== 'connected') {
  throw new Error(`Local Worker health/D1 failed (${health.status}).`);
}
const home = await request('/');
if (home.status < 300 || home.status >= 400 || !home.headers.get('location')?.includes('/login')) {
  throw new Error(`Anonymous home did not redirect to login (${home.status}).`);
}
for (const path of ['/login', '/register', '/forgot-password', '/reset-password']) {
  const page = await request(path);
  if (page.status !== 200) throw new Error(`${path} is unavailable (${page.status}).`);
}

const origin = url.origin;
const forged = { 'oai-authenticated-user-id': 'forged', 'oai-authenticated-user-email': 'forged@example.invalid' };
const checks = [
  ['GET /api/state', '/api/state', { headers: forged }],
  ['GET /api/daily', '/api/daily', { headers: forged }],
  ['GET /api/export', '/api/export', { headers: forged }],
  ['GET /api/admin/users', '/api/admin/users', { headers: forged }],
  ['PUT /api/state', '/api/state', { method: 'PUT', headers: { ...forged, origin, 'Content-Type': 'application/json' }, body: '{}' }],
  ['POST /api/daily', '/api/daily', { method: 'POST', headers: { ...forged, origin, 'Content-Type': 'application/json' }, body: '{}' }],
  ['POST /api/admin/users', '/api/admin/users', { method: 'POST', headers: { ...forged, origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'forged' }) }],
  ['POST /api/admin/backup', '/api/admin/backup', { method: 'POST', headers: { ...forged, origin } }],
];
const status = {};
for (const [label, path, options] of checks) {
  const response = await request(path, options);
  // The v1 workspace and daily write routes are retired and answer 410 before any identity check.
  const retired = path === '/api/state' || (path === '/api/daily' && options.method === 'POST');
  const expected = retired ? 410 : 401;
  if (response.status !== expected) throw new Error(`${label} returned ${response.status}; expected ${expected}.`);
  status[label] = response.status;
}
for (const method of ['GET', 'POST']) {
  const response = await request('/api/learning-run', { method, headers: { origin, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
  if (response.status !== 410) throw new Error(`/api/learning-run ${method} returned ${response.status}.`);
}

const publicSignup = await request('/api/auth/sign-up/email', {
  method: 'POST', headers: { origin, 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: `open-${Date.now()}@example.invalid`, name: 'Open signup smoke', password: 'Smoke-test-password-2026!' }),
});
if (publicSignup.status !== 200) throw new Error(`Public sign-up returned ${publicSignup.status}; expected 200.`);

const email = 'local@example.test';
const password = 'Local-smoke-password-2026!';
async function auth(path, payload, sessionCookie) {
  return request(`/api/auth/${path}`, {
    method: 'POST', headers: { origin, 'Content-Type': 'application/json', ...(sessionCookie ? { cookie: sessionCookie } : {}) }, body: JSON.stringify(payload),
  });
}
function cookie(response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')].filter(Boolean);
  if (!values.length) throw new Error('Auth response did not set a session cookie.');
  return values.map((value) => value.split(';', 1)[0]).join('; ');
}

const signup = await auth('sign-up/email', { email, name: 'Local smoke', password, callbackURL: '/' });
if (signup.status !== 200) throw new Error(`Local allowed sign-up failed (${signup.status}).`);
let sessionCookie = cookie(signup);
const signedIn = await request('/api/daily', { headers: { cookie: sessionCookie } });
if (signedIn.status !== 200) throw new Error(`Signed-in D1 read failed (${signedIn.status}).`);

const logout = await auth('sign-out', {}, sessionCookie);
if (logout.status !== 200) throw new Error(`Local sign-out failed (${logout.status}).`);
const loggedOut = await request('/api/daily', { headers: { cookie: sessionCookie } });
if (loggedOut.status !== 401) throw new Error(`Signed-out session still read lessons (${loggedOut.status}).`);

const signin = await auth('sign-in/email', { email, password, callbackURL: '/' });
if (signin.status !== 200) throw new Error(`Local sign-in failed (${signin.status}).`);
sessionCookie = cookie(signin);
const adminUsers = await request('/api/admin/users', { headers: { cookie: sessionCookie } });
const adminUsersBody = await adminUsers.json();
if (adminUsers.status !== 200 || !Array.isArray(adminUsersBody.users)) throw new Error(`Admin pending-user list failed (${adminUsers.status}).`);
const crossOriginApproval = await request('/api/admin/users', {
  method: 'POST', headers: { cookie: sessionCookie, origin: 'https://attacker.example', 'Content-Type': 'application/json' },
  body: JSON.stringify({ userId: 'open-smoke' }),
});
if (crossOriginApproval.status !== 403) throw new Error(`Cross-origin approval returned ${crossOriginApproval.status}; expected 403.`);
const readback = await request('/api/daily', { headers: { cookie: sessionCookie } });
if (readback.status !== 200) throw new Error(`Signed-in D1 read after sign-in failed (${readback.status}).`);
const finalLogout = await auth('sign-out', {}, sessionCookie);
if (finalLogout.status !== 200) throw new Error(`Final local sign-out failed (${finalLogout.status}).`);

console.log(JSON.stringify({
  health: health.status, d1: body.d1, publicAccountPages: 4, anonymousHome: home.status,
  forgedHeaderApiStatus: status, learningRun: 410, publicSignup: publicSignup.status,
  adminPendingUsers: adminUsers.status, crossOriginApproval: crossOriginApproval.status,
  localAuth: { signup: signup.status, read: signedIn.status, logout: logout.status, loggedOut: loggedOut.status, signin: signin.status, readback: readback.status },
}));
