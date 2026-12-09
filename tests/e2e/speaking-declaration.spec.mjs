import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';

const path = '/api/me/speaking-declaration';
const roleA = 'demo-adult', roleB = 'demo-admin';
const subject = profile => createHash('sha256').update('learning-hub:speaking-modal-subject:v1:' + profile).digest('hex');
const panel = page => page.getByRole('region', {name:'Lời xác nhận cho Bài Nói'});
const save = page => panel(page).getByRole('button',{name:'Lưu lời xác nhận'});
const withdraw = page => panel(page).getByRole('button',{name:'Rút lời xác nhận'});
const checkbox = page => panel(page).getByRole('checkbox');
const profileButton = page => page.getByRole('button',{name:'Đổi biểu tượng hồ sơ'});
async function open(page, focusSensitive = false) {
  const dialog = page.getByRole('dialog',{name:'Hồ sơ'});
  await expect(async () => {
    if (await dialog.isVisible()) return;
    const icon = profileButton(page);
    if (await icon.getAttribute('aria-expanded') !== 'true') {
      if (focusSensitive) await icon.evaluate(button => button.click());
      else await icon.click({timeout:2500});
    }
    const settings = page.getByRole('button',{name:'Hồ sơ',exact:true});
    await expect(settings).toBeVisible({timeout:1500});
    // The existing emoji editor auto-focuses an input; on emulated iPhone that can detach
    // the menu while a touch scroll is in progress. Dispatch the visible button in that case.
    if (focusSensitive) await settings.evaluate(button => button.click());
    else await settings.click({timeout:2500});
    await expect(dialog).toBeVisible({timeout:1500});
  }).toPass({timeout:15_000});
}
async function select(request, baseURL, id, action = 'select') {
  const response = await request.post('/api/profiles',{headers:{origin:baseURL},data:{action,...(id && {id})}});
  expect(response.status()).toBe(200);
}
async function visiblePick(page, name) {
  await page.goto('/');
  await page.getByRole('button',{name,exact:true}).click();
  await expect(profileButton(page)).toBeVisible();
}

test.beforeEach(async ({ context, page, baseURL }) => {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === baseURL && !url.pathname.startsWith('/api/speaking/calls') ? route.continue() : route.abort();
  });
  await page.addInitScript(() => {
    window.declarationMediaCalls = 0;
    Object.defineProperty(navigator,'mediaDevices',{value:{
      getUserMedia() { window.declarationMediaCalls++; throw Error('no microphone expected'); },
    }});
    window.MediaRecorder = function () { window.declarationMediaCalls++; throw Error('no recording expected'); };
  });
});

test('existing profile icon → Hồ sơ shows an unticked self declaration; save and withdraw never enable calls', async ({ page }) => {
  const callRequests = [];
  page.on('request',req=>{
    if (/\/api\/speaking\/calls|api\.openai\.com/.test(req.url())) callRequests.push(req.url());
  });
  await visiblePick(page,'Người học thử');
  await open(page);
  await expect(page.getByRole('dialog',{name:'Hồ sơ'})).toBeVisible();
  await expect(panel(page)).toContainText('Bài Nói vẫn tắt');
  await expect(panel(page)).toContainText('Hồ sơ đang xác nhận: Người học thử');
  await expect(panel(page)).toContainText('30 ngày');
  await expect(checkbox(page)).not.toBeChecked();
  await expect(save(page)).toBeDisabled();
  await checkbox(page).check();
  await save(page).click();
  await expect(panel(page)).toContainText('Đã lưu lời xác nhận. Bài Nói vẫn tắt.');
  await expect(checkbox(page)).toHaveCount(0);
  await withdraw(page).click();
  await expect(panel(page)).toContainText('Đã rút lời xác nhận.');
  await expect(checkbox(page)).not.toBeChecked();
  await expect(save(page)).toBeDisabled();
  expect(await page.evaluate(()=>window.declarationMediaCalls)).toBe(0);
  expect(callRequests).toEqual([]);
});

test('first request from stale A modal is blocked after same-cookie tab selects actionable B', async ({ page, context, baseURL }) => {
  const other = await context.newPage();
  try {
    await page.addInitScript(() => {
      const send = window.fetch;
      window.fetch = async (...args) => {
        if (String(args[0]) === '/api/me/speaking-declaration' && !args[1]?.method) {
          window.waitingForDeclaration = true;
          await new Promise(resolve=>{ window.resumeDeclaration = resolve; });
        }
        return send(...args);
      };
    });
    await visiblePick(page,'Người học thử');
    await other.goto('/');
    await open(page);
    await page.waitForFunction(()=>window.waitingForDeclaration);
    await select(other.request,baseURL,roleB);
    const b = await other.request.get(path,{headers:{'x-lh-speaking-subject':subject(roleB)}});
    expect(b.status()).toBe(200);
    expect((await b.json()).declare).toEqual(expect.any(String)); // Never pass just because B is blocked too.
    await page.evaluate(()=>window.resumeDeclaration());
    await expect(panel(page).getByRole('alert')).toContainText('Hồ sơ hoặc lời xác nhận đã thay đổi');
    await expect(checkbox(page)).toHaveCount(0);
    await expect(save(page)).toHaveCount(0);
    await expect(panel(page).getByText(/Hồ sơ đang xác nhận/)).toHaveCount(0);
    expect(await page.evaluate(()=>window.declarationMediaCalls)).toBe(0);
  } finally { await other.close(); }
});

test('manage has no self declaration panel and known child cannot affirm', async ({ page, request, baseURL }) => {
  // Select through the browser cookie jar. Seed only its already-selected offline marker so
  // legacy startup BroadcastChannel reload doesn't interrupt this negative dialog test.
  await page.addInitScript(id => {
    if (!localStorage.getItem('lh-offline-profile')) localStorage.setItem('lh-offline-profile',id);
  },roleA);
  await select(page.request,baseURL,roleA);
  await select(page.request,baseURL,null,'manage');
  await page.goto('/');
  await open(page,true);
  await expect(panel(page)).toHaveCount(0);
  const managementApi = await page.request.get(path,{headers:{'x-lh-speaking-subject':subject(roleA)}});
  expect(managementApi.status()).toBe(403);
  await select(page.request,baseURL,'demo-ech');
  await page.evaluate(() => localStorage.setItem('lh-offline-profile','demo-ech'));
  await page.goto('/');
  await open(page,true);
  await expect(panel(page)).toContainText('không thể lưu lời xác nhận mới');
  await expect(checkbox(page)).toHaveCount(0);
  const api = await request.get(path);
  expect(api.status()).toBe(403);
  expect(await page.evaluate(()=>window.declarationMediaCalls)).toBe(0);
});
