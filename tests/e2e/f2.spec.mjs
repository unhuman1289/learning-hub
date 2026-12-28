import { deskMinutes, deskReady, lessonWork, nextReader, openBook, openReader, openShelf } from './room.mjs';
import { openLessonSummary } from './lesson-summary.mjs';
import { test, expect } from '@playwright/test';
import { shapeNetwork } from './network.mjs';

test.describe('xác nhận lại quyền trước khi hiện dữ liệu', () => {
  test.use({ serviceWorkers: 'block' });

  const focus = page => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const lesson = 'les_00000000000000000001';
  const api = '/api/lessons/' + lesson;
  const start = async page => {
    await page.goto('/');
    await page.getByRole('button', { name: /Ếch thử/ }).tap();
    await deskReady(page);
  };

  test('Sổ mới giữ nội dung sau xác minh cùng hồ sơ, bỏ khi bị từ chối, nhận đúng một POST', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 });
    await start(page);
    await openShelf(page);
    const create = page.getByRole('button', { name: 'Sổ mới', exact: true });
    const title = page.getByLabel('Tên sổ');
    const goal = page.getByLabel('Bạn muốn học gì?');
    await create.tap();
    await title.fill('Sổ riêng');
    await goal.fill('Đọc hiểu');
    await page.mouse.click(10, 450);
    await expect(title).toHaveValue('Sổ riêng');
    await expect(goal).toHaveValue('Đọc hiểu');
    const room = /\/api\/today\?.*view=room/;
    const held = Promise.withResolvers();
    await page.route(room, async route => { await held.promise; await route.continue(); }, { times: 1 });
    await focus(page);
    await expect(title).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    held.resolve();
    await expect(title).toHaveValue('Sổ riêng');
    await expect(goal).toHaveValue('Đọc hiểu');
    await page.route(room, route => route.fulfill({ status: 403 }), { times: 1 });
    await focus(page);
    await expect(page.getByText('Hồ sơ hoặc quyền xem đã thay đổi.')).toBeVisible();
    await focus(page);
    await expect(create).toBeVisible();
    await expect(title).toHaveCount(0);
    await create.tap();
    await expect(title).toHaveValue('');
    await expect(goal).toHaveValue('');

    const name = 'Sổ thử ' + crypto.randomUUID().slice(0, 8);
    await title.fill(name);
    await goal.fill('Ôn tiếng Đức với câu ngắn.');
    const accepted = Promise.withResolvers(), release = Promise.withResolvers();
    let posts = 0;
    await page.route('**/api/subjects', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      posts++;
      const response = await route.fetch();
      accepted.resolve(response.status());
      await release.promise;
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Mở sổ', exact: true }).tap();
    expect(await accepted.promise).toBe(201);
    const refreshed = page.waitForResponse(room);
    await focus(page);
    await refreshed;
    await expect(title).toHaveValue(name);
    await expect(page.getByRole('dialog').locator('[type=submit]')).toBeDisabled();
    await page.mouse.click(10, 450);
    await page.keyboard.press('Escape');
    await expect(title).toHaveValue(name);
    release.resolve();
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    expect(posts).toBe(1);
  });

  for (const notebook of [true, false]) {
    test(`đổi cookie khi mở bài giữ kín và khôi phục nháp sau 403 (${notebook ? 'sổ' : 'bài'})`, async ({ page, baseURL }) => {
      await start(page);
      await openBook(page, 'Deutsch');
      const link = nextReader(page);
      const id = new URL(await link.getAttribute('href'), baseURL).searchParams.get('bai2');
      const subject = new URL(page.url()).searchParams.get('sach');
      await expect(page.locator('html')).toHaveAttribute('data-prefetched-lesson', id);
      const key = 'lh:lesson-draft:v2:demo-ech:' + id;
      const answer = 'Nháp riêng trên máy';
      const record = JSON.stringify({ draft: JSON.stringify({ revision: 0, answers: { i2: { answer } } }) });
      await page.evaluate(({ key, record }) => localStorage.setItem(key, record), { key, record });
      await focus(page);
      await expect(link).toHaveAccessibleName(/^Học tiếp · /);
      const select = id => page.request.post('/api/profiles', { headers: { origin: baseURL }, data: { action: 'select', id } });
      const bookEndpoint = '/api/subjects/' + subject + '?view=book';
      if (notebook) {
        expect((await select('demo-adult')).ok()).toBe(true);
      } else {
        await page.route('**' + bookEndpoint, async route => {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          expect((await select('demo-adult')).ok()).toBe(true);
          await route.fulfill({ response });
        }, { times: 1 });
      }
      const readerEndpoint = '/api/lessons/' + id + '?view=reader';
      const readerRequests = [];
      page.on('request', request => {
        if (request.url().endsWith(readerEndpoint)) readerRequests.push(request.url());
      });
      const endpoint = notebook ? bookEndpoint : readerEndpoint;
      let rejectedStatus;
      const release = Promise.withResolvers();
      await page.route('**' + endpoint, async route => {
        const response = await route.fetch();
        rejectedStatus = response.status();
        await release.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      try {
        await link.press('Enter');
        await expect.poll(() => rejectedStatus).toBe(403);
        if (notebook) await expect(lessonWork(page)).toHaveAttribute('aria-busy', 'true');
        else await expect(page.getByText('Đang mở bài…')).toBeVisible();
        await expect(page.locator('.lesson-flow')).toHaveCount(0);
        await expect(page.getByText(answer)).toHaveCount(0);
      } finally {
        release.resolve();
      }
      const alert = page.getByRole('alert');
      await expect(alert).toContainText('Hồ sơ hoặc quyền xem đã thay đổi.');
      await expect(page.getByText(answer)).toHaveCount(0);
      expect(readerRequests).toHaveLength(notebook ? 0 : 1);
      expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(record);
      expect((await select('demo-ech')).ok()).toBe(true);
      await page.route('**/api/lessons/*/draft', route => route.abort());
      if (notebook) {
        await expect(alert).toBeFocused();
        await alert.getByRole('button', { name: 'Thử lại' }).press('Enter');
        await link.press('Enter');
      } else await page.getByRole('button', { name: 'Thử kết nối lại' }).tap();
      await expect(page.locator('#answer-i2')).toHaveValue(answer);
    });
  }

  test('reader ẩn bài khi trở về từ lịch sử và khóa lại sau 401, 403 hoặc 404 khi lấy focus', async ({ page }) => {
    await start(page);
    await page.goto('/?bai2=' + lesson);
    const flow = page.locator('.lesson-flow');
    await expect(flow).toBeVisible();
    const transition = type => page.evaluate(type => window.dispatchEvent(new PageTransitionEvent(type, { persisted: true })), type);
    await transition('pagehide');
    await expect(flow).toHaveCount(0);
    await transition('pageshow');
    await expect(flow).toBeVisible();
    for (const status of [401, 403, 404]) {
      await page.route('**' + api, route => {
        expect(route.request().headers()['x-lh-profile']).toBe('demo-ech');
        return route.fulfill({ status });
      }, { times: 1 });
      await focus(page);
      await expect(page.getByRole('alert')).toContainText('Hồ sơ hoặc quyền xem đã thay đổi.');
      await expect(flow).toHaveCount(0);
      await page.getByRole('button', { name: 'Thử kết nối lại' }).tap();
      await expect(flow).toBeVisible();
    }
  });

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

test('thông báo thu hồi từ tab khác chặn cả phản hồi 200 trễ và bài đã mở', async ({ page, context, baseURL }) => {
  const lesson = 'les_00000000000000000001';
  const key = 'lh:lesson-draft:v2:demo-ech:' + lesson + ':submission';
  const answer = 'Lượt nộp riêng';
  const record = JSON.stringify({ draft: JSON.stringify({
    clientSubmissionId: crypto.randomUUID(), draftRevision: 0, stage: null, itemIds: null, answers: { i2: { answer } },
  }) });
  const select = id => page.request.post('/api/profiles', { headers: { origin: baseURL }, data: { action: 'select', id } });
  const writes = [];
  page.on('request', request => {
    if (request.url().includes('/api/lessons/') && request.method() !== 'GET') writes.push(request.method());
  });
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await page.evaluate(({ key, record }) => localStorage.setItem(key, record), { key, record });
  const second = await context.newPage();
  await second.goto('/');
  await deskReady(second);
  await page.addInitScript(() => {
    const send = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await send(...args);
      if (!window.heldReader && String(args[0]).includes('view=reader')) {
        // Hold an already decoded body so aborting the network alone cannot protect the UI.
        const body = await response.json();
        window.heldReader = response.status;
        await new Promise(resolve => { window.releaseReader = resolve; });
        return Response.json(body, { headers: response.headers });
      }
      return response;
    };
  });
  await page.goto('/?bai2=' + lesson);
  await expect.poll(() => page.evaluate(() => window.heldReader)).toBe(200);
  const deny = async () => {
    expect((await select('demo-adult')).ok()).toBe(true);
    const rejected = second.waitForResponse(r => r.url().includes('view=room') && r.status() === 403);
    await second.evaluate(() => window.dispatchEvent(new Event('focus')));
    await rejected;
    await expect(page.getByRole('alert')).toContainText('Hồ sơ hoặc quyền xem đã thay đổi.');
  };
  await deny();
  await page.evaluate(() => {
    window.releaseReader();
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await expect(page.locator('.lesson-flow')).toHaveCount(0);
  await expect(page.getByText(answer)).toHaveCount(0);
  expect((await select('demo-ech')).ok()).toBe(true);
  await page.getByRole('button', { name: 'Thử kết nối lại' }).tap();
  await expect(page.getByRole('button', { name: 'Kiểm tra lượt nộp' })).toBeVisible();
  await deny();
  await expect(page.locator('.lesson-flow')).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(record);
  expect(writes).toEqual([]);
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
  const choice = page.locator('.lesson-flow-window-page[data-active]').getByRole('radio', { name: 'Ich kann heute kochen.' });
  await expect(choice).toBeEnabled();
  await choice.press('Space');
  await expect(choice).toBeChecked();
  const summary = await openLessonSummary(page);
  const request = page.waitForResponse(r => r.url().endsWith('/submissions') && r.request().method() === 'POST');
  await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
  const response = await request;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ itemIds: null, stage: null });
  await expect(summary.getByText('Đã có kết quả bài làm.', { exact: true })).toBeVisible();
  const switchPerson = second.getByRole('button', { name: 'Đổi người', exact: true });
  await expect(switchPerson).toHaveClass(/lh-profile-trigger/);
  await switchPerson.tap();
  await second.getByRole("button", { name: "Chọn người học" }).tap();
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
      await expect(page.getByRole('alert')).toContainText('Hồ sơ hoặc quyền xem đã thay đổi.');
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
