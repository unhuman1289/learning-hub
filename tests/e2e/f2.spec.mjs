import { deskMinutes, deskReady, openReader, openShelf } from './room.mjs';
import { openLessonSummary } from './lesson-summary.mjs';
import { test, expect } from '@playwright/test';
import { shapeNetwork } from './network.mjs';

test.describe('xác nhận lại quyền trước khi hiện dữ liệu', () => {
  test.use({ serviceWorkers: 'block' });

  test('giữ giao diện trung tính cho đến khi yêu cầu mới được xác nhận', async ({ page }) => {
    test.setTimeout(45_000);
    await page.goto('/');
    await page.getByRole('button', { name: /Quản trị thử/ }).tap();
    await deskReady(page);
    const picker = page.getByLabel('Chọn sổ của người học');
    const ward = page.waitForResponse(response => response.url().includes('learner=demo-ech') && response.ok());
    await picker.selectOption('demo-ech');
    await ward;
    await deskReady(page);
    await expect(page.locator('.lh-desk-tile')).toHaveCount(3);

    const endpoint = /\/api\/today\?.*learner=demo-ech.*view=room/;
    const heldRequests = [];
    await page.route(endpoint, async route => {
      const request = heldRequests.shift();
      if (!request) return route.continue();
      request.started.resolve();
      await request.release.promise;
      try {
        await route.fulfill(request.response);
        request.finished.resolve(true);
      } catch {
        // The browser may already have canceled a superseded request.
        request.finished.resolve(false);
      }
    });
    const holdRoom = response => {
      const held = { response, started: Promise.withResolvers(), release: Promise.withResolvers(), finished: Promise.withResolvers() };
      heldRequests.push(held);
      return held;
    };
    const allowed = await page.request.get('/api/today?view=room&learner=demo-ech', {
      headers: { 'X-LH-Profile': 'demo-admin' },
    });
    expect(allowed.ok()).toBe(true);
    const original = await allowed.json();
    const updated = {
      ...original,
      learners: original.learners.map(learner => learner.id === 'demo-ech' ? { ...learner, name: 'Người học giả lập mới' } : learner),
      subjects: original.subjects.map(subject => subject.title === 'Deutsch' ? { ...subject, title: 'Sổ giả lập mới' } : subject),
    };
    const valid = { json: updated, headers: { 'X-LH-Profile': 'demo-admin' } };
    const denied = { status: 404, json: { error: 'Not found' } };
    const newBook = page.getByRole('link', { name: 'Mở sổ Sổ giả lập mới', exact: true });
    const contact = page.getByText('Sổ liên lạc', { exact: true });
    const neutral = async () => {
      await expect(page.locator('.lh-shelf-rows, .lh-desk-today')).toHaveCount(0);
      await expect(page.getByLabel(/Sổ của/)).toHaveCount(0);
      await expect(picker).toHaveCount(0);
      await expect(contact).toHaveCount(0);
      await expect(page.getByRole('heading', { name: /Sổ liên lạc/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Sổ mới' })).toHaveCount(0);
    };
    const showFreshShelf = async () => {
      await expect(newBook).toBeVisible();
      await expect(page.locator('.lh-shelf-rows .lh-row')).toHaveCount(updated.subjects.length);
      await expect(picker.locator('option:checked')).toHaveText('Người học giả lập mới');
      await expect(contact).toBeVisible();
    };

    const entering = holdRoom(valid);
    await openShelf(page);
    await entering.started.promise;
    await neutral();
    entering.release.resolve();
    expect(await entering.finished.promise).toBe(true);
    await showFreshShelf();
    await contact.click();
    await expect(page.getByRole('heading', { name: 'Sổ liên lạc · Người học giả lập mới' })).toBeVisible();

    const revalidating = holdRoom(valid);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await revalidating.started.promise;
    await neutral();
    revalidating.release.resolve();
    expect(await revalidating.finished.promise).toBe(true);
    await showFreshShelf();

    // A completion in another tab must revalidate only the learner currently on the shelf.
    const relay = learnerId => page.evaluate(learnerId => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'lh-lesson-completion',
        newValue: JSON.stringify({ learnerId, id: 'demo-lesson', subjectId: 'demo-book' }),
      }));
    }, learnerId);
    const completion = holdRoom(valid);
    await relay('demo-admin');
    await showFreshShelf();
    await relay('demo-ech');
    await completion.started.promise;
    await neutral();
    completion.release.resolve();
    expect(await completion.finished.promise).toBe(true);
    await showFreshShelf();

    await newBook.click();
    const bookTitle = page.getByRole('heading', { name: 'Deutsch', exact: true });
    await expect(bookTitle).toBeVisible();
    const bookStarted = Promise.withResolvers();
    const releaseBook = Promise.withResolvers();
    const bookEndpoint = /\/api\/subjects\/sub_[a-f0-9]+\?view=book&learner=demo-ech/;
    await page.route(bookEndpoint, async route => {
      bookStarted.resolve();
      await releaseBook.promise;
      await route.continue();
    }, { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await bookStarted.promise;
    await expect(bookTitle).toHaveCount(0);
    releaseBook.resolve();
    await expect(bookTitle).toBeVisible();
    const returning = holdRoom(valid);
    await page.goBack();
    await returning.started.promise;
    await neutral();

    const newer = holdRoom(denied);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await newer.started.promise;
    await neutral();
    newer.release.resolve();
    expect(await newer.finished.promise).toBe(true);
    await expect(page.getByText('Hồ sơ hoặc quyền xem đã thay đổi.', { exact: true })).toBeVisible();
    returning.release.resolve();
    await returning.finished.promise;
    await neutral();
    await expect(page.getByText('Hồ sơ hoặc quyền xem đã thay đổi.', { exact: true })).toBeVisible();
  });
});

test('bàn học offline và đổi hồ sơ trên hai tab', async ({ page, context }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await page.reload();
  await deskReady(page);
  await expect.poll(() => page.evaluate(async () => { const name = (await caches.keys()).find(x => x.startsWith("lh-static-")); return name ? (await (await caches.open(name)).keys()).some(x => /\/_next\/static\/.*\.js$/.test(x.url)) : false; })).toBe(true);
  const second = await context.newPage();
  await second.goto('/');
  await deskReady(second);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('status')).toContainText('Đang mất mạng');
  await expect(deskMinutes(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText(/Nhịp học|Cần ôn thêm/);
  await expect(page.getByRole('button', { name: 'Thử kết nối lại' })).toBeVisible();
  await context.setOffline(false);
  // WebKit can already have reloaded from the online event. Chromium may still show the retry button.
  await page.evaluate(() => document.querySelector('#reconnect')?.click()).catch(() => {});
  await deskReady(page);
  await openReader(page);
  await expect(page.locator('.lesson-flow')).toBeVisible();
  const firstPage = page.getByRole('button', { name: 'Bắt đầu bài' });
  if (await firstPage.isVisible()) await firstPage.tap();
  const choice = page.locator('.lesson-flow-window-page[data-active]').getByRole('checkbox').first();
  await expect(choice).toBeEnabled();
  await choice.press('Space');
  const summary = await openLessonSummary(page);
  const request = page.waitForResponse(r => r.url().endsWith('/submissions') && r.request().method() === 'POST');
  await summary.getByRole('button', { name: 'Nộp bài', exact: true }).tap();
  const response = await request;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ itemIds: null, stage: null });
  await expect(summary.getByText('Đã có kết quả bài làm.', { exact: true })).toBeVisible();
  const switchPerson = second.getByRole('button', { name: 'Đổi người', exact: true });
  await expect(switchPerson).toHaveClass(/notebook-switch/);
  await switchPerson.tap();
  await second.getByRole('button', { name: /Người học thử/ }).tap();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('lh-offline-profile'))).toBe('demo-adult');
  await page.waitForLoadState('domcontentloaded');
  await second.close();
});

test('mở bàn học lần hai', async ({ page, browserName }) => {
  await page.goto('/');
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await shapeNetwork(page, browserName);
  let start = performance.now();
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  const cold = performance.now() - start;
  await page.waitForLoadState("networkidle");
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  start = performance.now();
  await page.reload();
  await deskReady(page);
  const warm = performance.now() - start;
  console.log(JSON.stringify({ metric: 'f2-desk', cold, warm, project: browserName }));
  expect(warm).toBeLessThan(5000);
  expect(warm).toBeLessThan(cold);
});

test('đổi cookie ngoài tab giữ bàn học và tủ sách riêng tư khi mất mạng', async ({ page, context }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await page.reload();
  await deskReady(page);

  const origin = new URL(page.url()).origin;
  // Change the real signed session without sending a profile-change event to the old tab.
  expect((await context.request.post('/api/profiles', {
    headers: { origin }, data: { action: 'select', id: 'demo-adult' },
  })).ok()).toBe(true);
  const old = await context.request.post('/api/subjects', {
    headers: { origin, 'X-LH-Profile': 'demo-ech' }, data: { title: 'Sổ sai hồ sơ', goal: 'Không được lưu' },
  });
  const heldRoom = await context.request.get('/api/today?view=room', { headers: { 'X-LH-Profile': 'demo-ech' } });
  expect(heldRoom.status()).toBe(403);
  expect(await heldRoom.json()).not.toHaveProperty('study');
  expect(old.status()).toBe(403);
  const own = await context.request.get('/api/today?view=room', { headers: { 'X-LH-Profile': 'demo-adult' } });
  expect(own.status()).toBe(200);
  expect(own.headers()['x-lh-profile']).toBe('demo-adult');
  expect((await own.json()).subjects.map(subject => subject.title)).not.toContain('Sổ sai hồ sơ');

  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Hồ sơ hoặc quyền xem đã thay đổi.', { exact: false })).toBeVisible();
  await expect(deskMinutes(page)).toHaveCount(0);
  await expect(page.getByText('Đang hiển thị dữ liệu đã lưu.', { exact: false })).toHaveCount(0);
  // Reload the new session with the legacy local profile marker still set to the old one.
  await page.reload();
  await deskReady(page);
  expect(await page.evaluate(() => localStorage.getItem('lh-offline-profile'))).toBe('demo-ech');
  await openShelf(page);
  await expect(page.locator(".lh-shelf-rows")).toBeVisible();
  await context.setOffline(true);
  await expect(page.locator(".lh-shelf-rows")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("status")).toContainText("Kết nối lại để mở bàn học, tủ sách hoặc bài đang làm.");
  await expect(page.locator(".lh-shelf-rows")).toHaveCount(0);
  await page.goto("/");
  await expect(page.getByRole("status")).toContainText("Đang mất mạng.");
  await expect(deskMinutes(page)).toHaveCount(0);
});

test('thu hồi giám hộ xoá số liệu, sổ và danh sách người học', async ({ page, browser, baseURL }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Quản trị thử/ }).tap();
  await deskReady(page);
  const picker = page.getByLabel('Chọn sổ của người học');
  const ward = page.waitForResponse(response => response.url().includes('learner=demo-ech') && response.ok());
  await picker.selectOption('demo-ech');
  const before = await ward;
  expect((await before.json()).desk.review).toBeNull();
  await expect(deskMinutes(page)).toBeVisible();
  await openShelf(page);
  await expect(page.getByRole('link', { name: 'Mở sổ Deutsch', exact: true })).toBeVisible();
  await expect(page.getByText('Sổ liên lạc', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Mở sổ Deutsch', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Deutsch', exact: true })).toBeVisible();

  const admin = await browser.newContext({ baseURL });
  const headers = { origin: new URL(baseURL).origin };
  try {
    expect((await admin.request.post('/api/profiles', { headers, data: { action: 'select', id: 'demo-admin' } })).ok()).toBe(true);
    expect((await admin.request.post('/api/profiles', { headers, data: { action: 'manage' } })).ok()).toBe(true);
    const link = { guardianId: 'demo-admin', learnerId: 'demo-ech' };
    expect((await admin.request.post('/api/admin/family', { headers, data: { action: 'unlink', ...link } })).ok()).toBe(true);
    try {
      const revoked = await page.request.get('/api/today?view=room&learner=demo-ech', { headers: { 'X-LH-Profile': 'demo-admin' } });
      expect(revoked.status()).toBe(404);
      const bookDenied = page.waitForResponse(response => response.url().includes('view=book') && response.status() === 404);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await bookDenied;
      await expect(page.getByText('Chưa mở được sổ.', { exact: false })).toBeVisible();
      let release;
      const held = new Promise(resolve => { release = resolve; });
      await page.route('**/api/today?*view=room*', async route => { await held; await route.continue().catch(() => {}); });
      try {
        await page.goBack();
        await expect(page.getByRole('heading', { name: 'Tủ sách', exact: true })).toBeVisible();
        await expect(page.locator('.lh-shelf-rows')).toHaveCount(0);
        await expect(page.getByText('Sổ liên lạc', { exact: true })).toHaveCount(0);
      } finally { release(); }
      await expect(page.getByRole('link', { name: 'Mở sổ Deutsch', exact: true })).toHaveCount(0);
      await expect(picker).toHaveCount(0);
      const desk = page.getByRole('navigation', { name: 'Điều hướng chính' }).getByRole('link', { name: 'Bàn học' });
      await desk.click();
      await expect(deskMinutes(page)).toHaveCount(0);
      await expect(page.getByText('Đang hiển thị dữ liệu đã lưu.', { exact: false })).toHaveCount(0);
    } finally {
      expect((await admin.request.post('/api/admin/family', { headers, data: { action: 'link', ...link } })).ok()).toBe(true);
    }
  } finally { await admin.close(); }
});
