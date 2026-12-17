import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { deskReady, openBook, openNotebookSettings } from './room.mjs';

const id = 'sub_77777777777777777777';
const subject = '/api/subjects/' + id;
const profile = subject + '/learn-profile';
const manualOnly = process.env.E2E_MANUAL_PROFILE === '1';
const owner = 'demo-adult';
const firstStep = process.env.E2E_PROFILE_FIRST_STEP === '1';

test.use({ serviceWorkers: 'block' });

for (const width of [390, 1280]) {
  test(`Hồ sơ học edits, reloads and respects scope at ${width}px`, async ({ page, baseURL }, info) => {
    test.skip(firstStep, 'The first-step fixture requires email verification.');
    // Desktop coverage uses Chromium; the existing phone projects run both engines.
    test.skip(width > 390 && info.project.name === 'iphone-13', 'Desktop viewport uses Chromium.');
    await page.setViewportSize({ width, height: width > 390 ? 960 : 844 });
    const origin = new URL(baseURL).origin;
    let retiredRead = false;
    await page.context().route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      if (retiredRead && url.pathname + url.search === profile) {
        if (request.method() === 'GET') {
          const response = await route.fetch();
          return route.fulfill({ response, json: { ...await response.json(), formKey: 'retired-browser-fixture' } });
        }
        if (request.method() === 'PATCH') {
          expect(request.postDataJSON().formKey).toBe('retired-browser-fixture');
          retiredRead = false;
        }
      }
      return route.continue();
    });
    const headers = { origin, 'X-LH-Profile': owner };
    const select = id => page.request.post('/api/profiles', { headers: { origin }, data: { action: 'select', id } });
    await page.goto('/');
    await page.getByRole('button', { name: 'Người học thử' }).click();
    await deskReady(page);

    const get = () => page.request.get(profile, { headers });
    const baseline = await get();
    expect(baseline.ok(), await baseline.text()).toBe(true);
    expect(baseline.headers()['cache-control']).toBe('private, no-store');
    let before = await baseline.json();
    if (before.optedIn) {
      const reset = await page.request.patch(profile, { headers, data: {
        revision: before.revision, epoch: before.epoch, formKey: before.formKey, optedIn: false, weekly: false,
      } });
      expect(reset.ok(), await reset.text()).toBe(true);
      before = await reset.json();
    }
    expect(before.optedIn).toBe(false);
    if (manualOnly) {
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      expect(before.formKey).toMatch(new RegExp('^profile-manual-v1:learning-hub-local:' + sha + ':' + 'b'.repeat(32) + ':[0-9a-f]{32}$'));
      expect(before.assessment).toEqual({ scoredAttempts: 0, meanPercent: null });
    }
    expect((await page.request.get(profile)).status()).toBe(404);
    expect((await page.request.patch(profile, { headers, data: {
      revision: before.revision, epoch: before.epoch, optedIn: true, weekly: false,
    } })).status()).toBe(409);
    expect(await (await get()).json()).toEqual(before);

    const dialog = page.getByRole('dialog', { name: 'Hồ sơ học' });
    const settingsEntry = page.getByRole('button', { name: 'Hồ sơ học', exact: true });
    const enterSettings = async title => {
      await openBook(page, title);
      const tabs = page.getByRole('navigation', { name: 'Trang trong sổ' });
      await expect(tabs.getByRole('link', { name: 'Bài học' })).toHaveAttribute('aria-current', 'page');
      await tabs.getByRole('link', { name: 'Giáo án' }).click();
      await expect(page.getByRole('button', { name: 'Hồ sơ học' })).toBeVisible();
      await openNotebookSettings(page);
      await expect(dialog).toBeVisible();
    };
    await enterSettings('Sổ Đức thử');
    await expect(dialog.getByRole('textbox', { name: 'Cách học trong sổ', exact: true })).toBeVisible();
    const german = dialog;
    await expect(german).toBeVisible();
    await expect(german.getByRole('textbox', { name: 'Cách học trong sổ', exact: true })).toBeEditable();
    await expect(german.getByRole('checkbox', { name: 'Cho phép rà soát cách luyện' })).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Cập nhật giáo án ngay' })).toHaveCount(0);
    expect((await page.request.get('/api/subjects/sub_88888888888888888888/learn-profile', { headers })).status()).toBe(404);
    await page.keyboard.press('Escape');
    await expect(settingsEntry).toBeFocused();
    await page.goto('/');
    await deskReady(page);
    await enterSettings('Đọc về hệ thống');
    const card = page.locator('details').filter({ has: page.getByText('Quyền dùng kết quả học',{exact:true}) });
    const goal = dialog.getByRole('textbox', { name: 'Cách học trong sổ', exact: true });
    await expect(dialog.getByRole('textbox', { name: 'Cách học trong sổ', exact: true })).toHaveCount(1);
    const save = dialog.getByRole('button', { name: 'Lưu', exact: true });
    const optIn = card.getByRole('checkbox', { name: 'Cho phép rà soát cách luyện' });
    const weekly = card.getByRole('checkbox', { name: 'Rà soát mỗi Chủ nhật' });
    const manual = card.getByRole('button', { name: 'Cập nhật giáo án ngay' });
    const guidance = card.getByText('Xem một ví dụ có hướng dẫn, sau đó tự làm một bài tương tự và đối chiếu kết quả.');
    const newGoal = (await goal.inputValue()).endsWith('ví dụ minh họa.')
      ? 'Giải thích hệ thống qua một ví dụ kiểm tra.'
      : 'Giải thích hệ thống qua một ví dụ minh họa.';
    const score = card.getByText('1 lượt tự làm lần đầu đã chấm · Trung bình 50%');
    const step = card.getByText('Giải thích một hệ thống');
    await goal.fill(newGoal);
    await save.click();
    await expect(dialog.getByText('Đã lưu.',{exact:true})).toBeVisible();
    await dialog.getByRole('button',{name:'Đóng Hồ sơ học'}).click();
    retiredRead = true;
    await card.locator('summary').click();
    if (manualOnly) {
      await expect(card.getByText(/Bật rà soát để xem/)).toBeVisible();
      await expect(score).toHaveCount(0);
      await expect(step).toHaveCount(0);
      await expect(card.getByRole('checkbox', { name: /OpenAI/ })).toHaveCount(0);
      await expect(weekly).toHaveCount(0);
    } else await expect(weekly).toBeDisabled();
    await expect(optIn).toBeVisible();
    await expect(optIn).toBeEnabled();
    await expect(optIn).not.toBeChecked();
    await expect(manual).toBeDisabled();
    if (manualOnly) {
      await manual.scrollIntoViewIfNeeded();
      await expect(optIn).toBeInViewport();
      await page.screenshot({ path: info.outputPath('profile-off-' + width + '.png') });
    }
    const update = (method, act) => {
      const response = page.waitForResponse(item => item.url().endsWith(profile) && item.request().method() === method);
      return act().then(() => response);
    };
    expect((await update('PATCH', () => optIn.click())).status()).toBe(409);
    await expect(card.getByRole('status').last()).toHaveText('Sổ vừa thay đổi. Tải lại Hồ sơ học rồi thử lại.');
    await expect(optIn).toBeEnabled();
    await expect(optIn).not.toBeChecked();
    expect((await update('PATCH', () => optIn.click())).ok()).toBe(true);
    await expect(optIn).toBeChecked();
    await expect(score).toBeVisible();
    await expect(step).toBeVisible();
    if (!manualOnly) {
      await expect(weekly).toBeEnabled();
      expect((await update('PATCH', () => weekly.click())).ok()).toBe(true);
      await expect(weekly).toBeChecked();
    }
    await expect(manual).toBeEnabled();
    const reviewed = await update('POST', () => manual.click());
    expect(reviewed.ok(), await reviewed.text()).toBe(true);
    expect((await reviewed.json()).status).toBe('updated');
    await expect(guidance).toBeVisible();
    await expect(card.getByRole('status').last()).toHaveText('Đã lưu cách luyện cho bước chưa giao tiếp theo.');
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await manual.scrollIntoViewIfNeeded();
    await manual.focus();
    await expect(manual).toBeFocused();
    await expect(manual).toBeInViewport();
    await page.screenshot({ path: info.outputPath('learn-profile-' + width + '.png') });

    const current = await (await get()).json();
    const stale = await page.request.post(profile, { headers, data: {
      revision: before.revision, epoch: current.epoch, formKey: current.formKey,
    } });
    expect(stale.status()).toBe(409);
    expect((await page.request.post(profile, { headers: { ...headers, origin: 'https://other.invalid' }, data: {
      revision: current.revision,
    } })).status()).toBe(403);
    await page.reload();
    await openNotebookSettings(page);
    await expect(goal).toHaveValue(newGoal);
    await dialog.getByRole('button',{name:'Đóng Hồ sơ học'}).click();
    await card.locator('summary').click();
    if (!manualOnly) await expect(weekly).toBeChecked();
    await expect(guidance).toBeVisible();
    expect((await update('PATCH', () => optIn.click())).ok()).toBe(true);
    await expect(optIn).not.toBeChecked();
    await expect(guidance).toHaveCount(0);

    expect((await (await get()).json()).assessment).toEqual(before.assessment);

    expect((await page.request.post('/api/profiles', { headers: { origin }, data: { action: 'manage' } })).ok()).toBe(true);
    expect((await get()).status()).toBe(404);
    expect((await select('demo-ech')).ok()).toBe(true);
    expect((await get()).status()).toBe(403);
    expect((await page.request.get(profile, { headers: { ...headers, 'X-LH-Profile': 'demo-ech' } })).status()).toBe(404);
  });
}

test('Hồ sơ học offers standalone email verification before showing review', async ({page, baseURL}) => {
  test.skip(!firstStep, 'Requires the standalone Profile verification fixture.');
  const origin = new URL(baseURL).origin;
  await page.context().route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('/');
  await page.getByRole('button', {name:'Người học thử'}).click();
  await deskReady(page);
  await openBook(page,'Đọc về hệ thống');
  await page.getByRole('navigation',{name:'Trang trong sổ'}).getByRole('link',{name:'Giáo án'}).click();
  const card = page.locator('details').filter({has:page.getByText('Quyền dùng kết quả học',{exact:true})});
  await card.locator('summary').click();
  const verification = card.getByRole('group',{name:'Xác minh riêng cho Hồ sơ học'});
  await expect(verification).toBeVisible();
  await expect(card.getByRole('checkbox',{name:'Cho phép rà soát cách luyện'})).toHaveCount(0);
  const send = verification.getByRole('button',{name:'Gửi mã xác minh'});
  await expect(send).toBeDisabled();
  await verification.getByRole('checkbox',{name:/Tôi muốn nhận mã Hồ sơ học/}).check();
  await expect(send).toBeEnabled();
  await verification.getByRole('button',{name:'Tôi đã có mã'}).click();
  await expect(verification.getByRole('textbox',{name:'Mã xác minh 6 chữ số'})).toBeVisible();
  expect((await page.request.get(profile,{headers:{'X-LH-Profile':owner}})).status()).toBe(404);
});

test('basic Hồ sơ học stays available in two books without advanced consent', async ({page, baseURL}) => {
  const origin = new URL(baseURL).origin;
  const advanced = [];
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.includes('/learn-profile')) advanced.push([url.pathname, route.request().method()]);
    return route.continue();
  });
  await page.goto('/');
  await page.getByRole('button', {name:'Người học thử'}).click();
  await deskReady(page);

  for (const [title, snippet] of [['Sổ Đức thử', 'Mục tiêu tiếng Đức'], ['Đọc về hệ thống', 'Mục tiêu đọc hệ thống']]) {
    await openBook(page, title);
    await page.getByRole('navigation', {name:'Trang trong sổ'}).getByRole('link', {name:'Giáo án'}).click();
    const local = page.getByRole('button', {name:'Hồ sơ học'});
    await expect(local).toBeVisible();
    await openNotebookSettings(page);
    const dialog = page.getByRole('dialog', {name:'Hồ sơ học'});
    await expect(dialog.getByText(title, {exact:true})).toHaveCount(0);
    await expect(dialog.getByText('Learn dùng phần này khi soạn bài mới và điều chỉnh giáo án. Đừng nhập thông tin riêng tư.', {exact:true})).toHaveCount(0);
    const goal = dialog.getByRole('textbox', {name:'Cách học trong sổ', exact:true});
    const old = await goal.inputValue();
    const next = old === snippet ? snippet + ' hôm nay' : snippet;
    await goal.fill(next);
    await dialog.getByRole('button', {name:'Lưu', exact:true}).click();
    await expect(dialog.getByText('Đã lưu.', {exact:true})).toBeVisible();
    await goal.fill(old);
    await dialog.getByRole('button', {name:'Lưu', exact:true}).click();
    await expect(dialog.getByText('Đã lưu.', {exact:true})).toBeVisible();
    const guarded = dialog.getByRole('checkbox', {name:'Cho phép rà soát cách luyện'});
    if (await guarded.count()) await expect(guarded).not.toBeChecked();
    await dialog.getByRole('button', {name:'Đóng Hồ sơ học'}).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('heading', {name:title, exact:true})).toBeVisible();
    await page.goto('/');
    await deskReady(page);
  }
  expect(advanced.filter(([, method]) => method !== 'GET')).toEqual([]);

  const headers = {origin};
  expect((await page.request.post('/api/profiles', {headers, data:{action:'select',id:'demo-ech'}})).ok()).toBe(true);
  const forbidden = await page.request.get(subject + '?view=book', {headers:{'X-LH-Profile':'demo-ech'}});
  expect([403, 404]).toContain(forbidden.status());
});
