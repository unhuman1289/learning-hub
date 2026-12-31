import { deskReady, nextReader, openBook } from './room.mjs';
import { test, expect } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';
import { answer, draft, envelope, hash, input, lessonId, newerKey, received } from './fixtures/a1-work.mjs';

const path = '/?bai2=' + lessonId;
const api = '/api/lessons/' + lessonId;
const fixtureReader = '/api/lessons/les_00000000000000000001?view=reader';
const field = page => page.locator('.lesson-flow-window-page[data-active]').getByRole('textbox', { name: 'Bài làm của bạn' });
test.use({ reducedMotion: 'reduce', serviceWorkers: 'block' });

async function fixture(page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  const base = await (await page.request.get(fixtureReader)).json();
  const owner = await page.evaluate(() => localStorage.getItem('lh-offline-profile'));
  expect(owner).toBe('demo-ech');
  const storage = 'lh:lesson-draft:v2:' + owner + ':' + lessonId;
  const item = { ...base.lesson.items.find(i => i.input === 'short'), id: 'i1', prompt: 'Viết số một nghìn.' };
  const state = { draftRevision: 7, draft: {}, completedAt: null, gradingPending: false };
  const history = [];
  const requests = [];
  const model = {
    state, history, requests, storage, readerDown: false, onPost: null, onPut: null, onReconcile: null,
    commit(data) {
      const entry = received(data);
      history.unshift({ entry, data });
      Object.assign(state, { draftRevision: state.draftRevision + 1, draft: data.answers });
      return { ...state, submission: { ...entry, replayed: false } };
    },
  };
  await page.context().route(url => url.pathname === api || url.pathname.startsWith(api + '/'), async route => {
    const req = route.request(), url = new URL(req.url());
    const endpoint = url.pathname.slice(api.length), method = req.method();
    const data = req.postDataJSON();
    requests.push({ endpoint, method, data, key: url.searchParams.get('clientSubmissionId') });
    const submissions = history.map(({ entry }) => entry);
    const lesson = { ...base.lesson, ...state, id: lessonId, items: [item], stages: [] };
    if (endpoint === '/submissions' && method === 'POST') {
      if (model.onPost) return model.onPost(route, data);
      return route.fulfill({ json: model.commit(data) });
    }
    if (endpoint === '/submissions') {
      if (model.onReconcile) return model.onReconcile(route);
      const found = history.find(({ data }) => data.clientSubmissionId === url.searchParams.get('clientSubmissionId'));
      return route.fulfill({ json: { ...state, keyConflict: false, requestHash: found ? hash(found.data) : null, submission: found?.entry ?? null } });
    }
    if (endpoint === '/draft') {
      if (model.onPut) return model.onPut(route, data);
      Object.assign(state, { draftRevision: state.draftRevision + 1, draft: data.answers });
      return route.fulfill({ json: { revision: state.draftRevision } });
    }
    if (endpoint === '/completion') {
      state.completedAt = null;
      return route.fulfill({ json: { completed: false, completedAt: null, updated: lesson.updated } });
    }
    if (endpoint === '/summary') return route.fulfill({ json: { summary: {
      needsCorrection: 0, unanswered: 0, minutes: 0, hintsUsed: 0, needsPractice: [], comments: [],
    } } });
    if (endpoint === '/feedback') return route.fulfill({ json: { lesson, submissions, changed: false } });
    if (method === 'GET' && endpoint === '/tutor') {
      return route.fulfill({ json: { turns: [], enabled: false, remaining: 0, displayName: '', self: 'con', call: '' } });
    }
    if (method === 'GET' && endpoint === '') {
      if (model.readerDown) return route.abort();
      if (url.searchParams.get('view') === 'reader') {
        return route.fulfill({ headers: { 'X-LH-Profile': route.request().headers()['x-lh-profile'] }, json: { ...base, lesson, submissions, pageEdgeHint: false } });
      }
      return route.fulfill({ json: { lesson: { ...lesson, lastSubmission: submissions[0] ?? null } } });
    }
    test.info().annotations.push({ type: 'unexpected fixture request', description: method + ' ' + endpoint });
    return route.fulfill({ status: 501, json: { error: 'Unexpected A1 fixture request' } });
  });
  return model;
}

async function records(page, entries) {
  await page.evaluate(values => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, entries);
}

function lessonResponse(page, endpoint, method) {
  return page.waitForResponse(response => new URL(response.url()).pathname === api + endpoint &&
    response.request().method() === method, { timeout: 10_000 });
}

for (const queued of [false, true]) {
  test('A1 preserves expired ' + (queued ? 'pending work' : 'draft work') + ' privately until reader verification', async ({ page }) => {
    const server = await fixture(page);
    const saved = input('Bài cũ còn trên máy');
    const key = server.storage + (queued ? ':submission' : '');
    const record = envelope(queued ? saved : draft(saved.answers.i1.answer));
    await records(page, { [key]: record });
    server.readerDown = true;
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Thử kết nối lại' })).toBeVisible();
    await expect(page.getByText(saved.answers.i1.answer, { exact: true })).toHaveCount(0);
    await expect(page.locator('.lesson-flow')).toHaveCount(0);
    expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(record);
    expect(server.requests.every(request => request.method === 'GET')).toBe(true);
    server.readerDown = false;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    if (queued) {
      await expect.poll(() => server.history.length).toBe(1);
      expect(server.requests.filter(r => r.endpoint === '/submissions').slice(0, 2)).toEqual([
        expect.objectContaining({ method: 'GET', key: saved.clientSubmissionId }),
        expect.objectContaining({ method: 'POST', data: saved }),
      ]);
    } else {
      await expect(field(page)).toHaveValue(saved.answers.i1.answer);
      await expect.poll(() => server.state.draftRevision).toBe(8);
    }
  });
}

test('A1 late autosave acknowledgement leaves the persisted newer draft intact', async ({ page, context }) => {
  const server = await fixture(page);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.state.draft = answer('Bản ban đầu');
  server.onPut = async (route, data) => {
    Object.assign(server.state, { draftRevision: 8, draft: data.answers });
    await held;
    return route.fulfill({ json: { revision: 8 } });
  };
  await page.goto(path);
  await field(page).fill('Bản từ thẻ thứ nhất');
  await expect.poll(() => server.state.draftRevision).toBe(8);
  const second = await context.newPage();
  await second.goto('/');
  const newer = envelope(draft('Bản từ thẻ thứ hai', 8));
  await records(second, { [server.storage]: newer });
  release();
  await expect(page.getByText('Đã lưu nháp', { exact: true })).toBeVisible();
  expect(await second.evaluate(key => localStorage.getItem(key), server.storage)).toBe(newer);
});

test('A1 an autosave recovered after a lost response keeps the exact server revision', async ({ page }) => {
  const server = await fixture(page);
  server.state.draft = answer('Nháp ban đầu');
  server.onPut = async (route, data) => {
    expect(data.revision).toBe(7);
    Object.assign(server.state, { draftRevision: 8, draft: data.answers });
    await route.abort();
  };
  await page.goto(path);
  await field(page).fill('Nội dung chính xác');
  await expect(page.getByText('Đã lưu nháp', { exact: true })).toBeVisible();
  await page.reload();
  await expect(field(page)).toHaveValue('Nội dung chính xác');
  expect(server.requests.filter(r => r.method === 'PUT')).toHaveLength(1);
  expect(server.state.draftRevision).toBe(8);
  server.onPut = null;
  await field(page).fill('Nội dung sau khi tải lại');
  await expect.poll(() => server.state.draftRevision).toBe(9);
  expect(server.requests.filter(r => r.method === 'PUT').map(r => r.data.revision)).toEqual([7, 8]);
  expect(server.state.draft).toEqual(answer('Nội dung sau khi tải lại'));
});

const checkSubmission = summary => summary.getByRole('button', { name: 'Kiểm tra lượt nộp', exact: true });
const retrySubmission = async summary => {
  await checkSubmission(summary).tap();
  await summary.getByRole('button', { name: 'Thử nộp lại', exact: true }).tap();
};

for (const newer of [false, true]) {
  test('A1 lost submit response acknowledges once' + (newer ? ' and preserves a second tab' : ' after a later server draft'), async ({ page, context }) => {
    const server = await fixture(page);
    const saved = input('Lượt đầu');
    await records(page, { [server.storage]: envelope(draft('Lượt đầu')), [server.storage + ':submission']: envelope(saved) });
    server.onPost = async (route, data) => {
      server.commit(data);
      Object.assign(server.state, { draftRevision: 9, draft: answer('Nháp đến sau trên máy chủ') });
      await route.abort();
    };
    await page.goto(path);
    const summary = await openLessonSummary(page);
    await retrySubmission(summary);
    await expect(checkSubmission(summary)).toBeVisible();
    let expected = { [server.storage]: null, [server.storage + ':submission']: null };
    if (newer) {
      let release;
      const held = new Promise(resolve => { release = resolve; });
      server.onReconcile = async route => {
        await held;
        return route.fulfill({ json: {
          ...server.state, submission: received(saved), requestHash: hash(saved), keyConflict: false,
        } });
      };
      await checkSubmission(summary).tap();
      await expect.poll(() => server.requests.filter(r => r.endpoint === '/submissions').length).toBe(4);
      const second = await context.newPage();
      await second.goto('/');
      expected = {
        [server.storage]: envelope(draft('Bản trên thẻ khác', 9)),
        [server.storage + ':submission']: envelope({ ...input('Bản trên thẻ khác', newerKey), draftRevision: 9 }),
      };
      await records(second, expected);
      release();
    } else await checkSubmission(summary).tap();
    await expect(page.getByText(/Lượt nộp đã lưu. Có bản nháp mới hơn/)).toBeVisible();
    for (const [key, value] of Object.entries(expected)) expect(await page.evaluate(k => localStorage.getItem(k), key)).toBe(value);
    expect(server.requests.filter(r => r.endpoint === '/submissions').map(r => r.method)).toEqual(['GET', 'GET', 'POST', 'GET']);
    expect(server.history.map(({ entry }) => entry.attempts.length)).toEqual([1]);
  });
}

for (const code of ['revision_conflict', 'submission_conflict', 'lesson_completed', 'assessment_pending', undefined]) {
  test('A1 reconciles 409 ' + (code ?? 'legacy') + ' and preserves its key', async ({ page }) => {
    const server = await fixture(page);
    const saved = input('Bản đang giữ');
    await records(page, { [server.storage + ':submission']: envelope(saved) });
    server.onPost = async route => {
      if (code === 'revision_conflict') Object.assign(server.state, { draftRevision: 8, draft: answer('Bản máy chủ') });
      if (code === 'lesson_completed') server.state.completedAt = '2026-10-12T10:00:00Z';
      if (code === 'assessment_pending') server.state.gradingPending = true;
      return route.fulfill({ status: 409, json: { error: 'Synthetic rejection', code } });
    };
    await page.goto(path);
    const summary = await openLessonSummary(page);
    await retrySubmission(summary);
    await expect.poll(() => server.requests.filter(r => r.endpoint === '/submissions').map(r => r.method)).toEqual(['GET', 'GET', 'POST', 'GET']);
    if (code === 'lesson_completed') {
      await expect(summary.getByRole('button', { name: /Mở lại|Bỏ dấu/ })).toBeEnabled();
      await expect(summary.getByRole('button', { name: 'Thử nộp lại' })).toHaveCount(0);
    } else if (code === 'assessment_pending') {
      await expect(summary.getByRole('button', { name: 'Kiểm tra lượt nộp' })).toBeVisible();
    } else {
      await page.getByText('So sánh hai bản bài làm').tap();
      await expect(page.getByText('Bản đang giữ', { exact: true })).toBeVisible();
      page.once('dialog', dialog => dialog.dismiss());
      await page.getByRole('button', { name: 'Dùng bản trên máy này' }).tap();
    }
    const raw = await page.evaluate(key => localStorage.getItem(key + ':submission'), server.storage);
    expect(JSON.parse(JSON.parse(raw).draft)).toEqual(saved);
    expect(server.requests.filter(r => r.method !== 'GET')).toHaveLength(1);
    expect(server.history).toEqual([]);
    if (code === 'revision_conflict') {
      server.onPost = null;
      page.once('dialog', dialog => dialog.accept());
      await page.getByRole('button', { name: 'Dùng bản trên máy này' }).tap();
      await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
      await expect.poll(() => server.history.length).toBe(1);
      const writes = server.requests.filter(r => r.method !== 'GET');
      expect(writes[1].data.revision ?? writes[1].data.draftRevision).toBe(8);
      expect(server.history[0].data.clientSubmissionId).not.toBe(saved.clientSubmissionId);
      expect(server.history[0].data.answers).toEqual(saved.answers);
    }
  });
}

test('A1 retries the same key when assessment finishes between 409 and reconcile', async ({ page }) => {
  const server = await fixture(page);
  const saved = input('Bản đang giữ');
  await records(page, { [server.storage + ':submission']: envelope(saved) });
  server.onPost = async route => {
    server.state.gradingPending = false;
    server.onPost = null;
    await route.fulfill({ status: 409, json: { error: 'Lượt trước đang chờ chấm.', code: 'assessment_pending' } });
  };
  await page.goto(path);
  const summary = await openLessonSummary(page);
  await retrySubmission(summary);
  await expect.poll(() => server.requests.filter(r => r.endpoint === '/submissions').map(r => r.method))
    .toEqual(['GET', 'GET', 'POST', 'GET']);
  await expect(checkSubmission(summary)).toBeEnabled();
  await expect(page.getByText('So sánh hai bản bài làm')).toHaveCount(0);
  await retrySubmission(summary);
  await expect.poll(() => server.history.length).toBe(1);
  expect(server.history[0].data).toEqual(saved);
});

for (const status of [400, 413, 422]) {
  test('A1 POST ' + status + ' restores editing when local writes fail', async ({ page }) => {
    const server = await fixture(page);
    await records(page, { [server.storage + ':submission']: envelope(input('1.000')) });
    server.state.draft = answer('Bản ban đầu');
    server.onPost = async (route, data) => data.answers.i1.answer === '1.000'
      ? route.fulfill({ status, json: { error: 'Hãy sửa bài làm.' } })
      : route.fulfill({ json: server.commit(data) });
    await page.goto(path);
    await page.evaluate(key => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (item, value) {
        if (this === localStorage && item.startsWith(key)) throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
        return write.call(this, item, value);
      };
    }, server.storage);
    const summary = await openLessonSummary(page);
    await retrySubmission(summary);
    await expect(page.getByText('Hãy sửa bài làm.')).toBeVisible();
    expect(server.history).toHaveLength(0);
    await summary.getByRole('button', { name: /^Câu 1/ }).tap();
    await expect(field(page)).toBeEditable();
    await expect(field(page)).toHaveValue('1.000');
    await field(page).fill('1000');
    await (await openLessonSummary(page)).getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
    await expect.poll(() => server.history.length).toBe(1);
    const posts = server.requests.filter(r => r.method === 'POST' && r.endpoint === '/submissions');
    expect(posts[1].data.clientSubmissionId).not.toBe(posts[0].data.clientSubmissionId);
    expect(server.history[0].entry.attempts).toHaveLength(1);
    await expect(summary.getByText('Đã có kết quả bài làm.', { exact: true })).toBeVisible();
    expect(await page.evaluate(key => localStorage.getItem(key + ':submission'), server.storage)).toBeNull();
  });
}

test('A1 failed preflight and 429 retain the immutable payload', async ({ page }) => {
  const server = await fixture(page);
  const saved = input('1000');
  await records(page, { [server.storage + ':submission']: envelope(saved) });
  server.onReconcile = route => route.fulfill({ status: 422, json: { error: 'Synthetic GET error' } });
  server.onPost = route => route.fulfill({ status: 429, headers: { 'Retry-After': '60' }, json: { error: 'Synthetic wait' } });
  await page.goto(path);
  const summary = await openLessonSummary(page);
  const [preflight] = await Promise.all([lessonResponse(page, '/submissions', 'GET'), checkSubmission(summary).tap()]);
  expect(preflight.status()).toBe(422);
  expect(await preflight.json()).toEqual({ error: 'Synthetic GET error' });
  expect(new URL(preflight.url()).searchParams.get('clientSubmissionId')).toBe(saved.clientSubmissionId);
  await expect(summary.getByRole('alert').filter({ hasText: 'Synthetic GET error' })).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key + ':submission'), server.storage)).toBe(envelope(saved));
  expect(server.requests.filter(r => r.method === 'POST')).toEqual([]);
  server.onReconcile = null;
  const [limited] = await Promise.all([lessonResponse(page, '/submissions', 'POST'), retrySubmission(summary)]);
  expect(limited.status()).toBe(429);
  expect(await limited.json()).toEqual({ error: 'Synthetic wait' });
  expect(limited.headers()['retry-after']).toBe('60');
  await expect(summary.getByRole('alert').filter({ hasText: 'Synthetic wait' })).toBeVisible();
  await checkSubmission(summary).tap();
  await expect(summary.getByRole('alert').filter({ hasText: 'Hãy đợi trước khi thử lại' })).toBeVisible();
  expect(server.requests.filter(r => r.endpoint === '/submissions').map(r => [r.method, r.key ?? r.data.clientSubmissionId]))
    .toEqual([['GET', saved.clientSubmissionId], ['GET', saved.clientSubmissionId], ['GET', saved.clientSubmissionId], ['POST', saved.clientSubmissionId]]);
  expect(limited.request().postDataJSON()).toEqual(saved);
  expect(server.state.draftRevision).toBe(7);
  expect(server.history).toEqual([]);
  await page.clock.setFixedTime(new Date(Date.now() + 61_000));
  server.onPost = null;
  await retrySubmission(summary);
  await expect.poll(() => server.history.length).toBe(1);
  expect(server.requests.filter(r => r.method === 'POST').map(r => r.data)).toEqual([saved, saved]);
});

async function retryOfflineNavigation(page) {
  return page.evaluate(() => {
    const reconnect = document.querySelector('#reconnect');
    if (!(reconnect instanceof HTMLButtonElement)) return 'already-online';
    setTimeout(() => reconnect.click(), 0);
    return 'manual-retry';
  });
}

test.describe('A1 service worker navigation fallback', () => {
  test.use({ serviceWorkers: 'allow' });

  for (const mode of ['automatic online event','manual retry button']) test(`keeps offline work private and reconciles once via ${mode}`, async ({ page, context }, info) => {
    // Control the browser notification because emulated network transitions dispatch it at different times.
    // The automatic case delivers it explicitly after restoring real localhost traffic.
    await page.addInitScript(() => {
      addEventListener('online', event => {
        if (event.isTrusted && document.querySelector('#reconnect')) event.stopImmediatePropagation();
      }, true);
      addEventListener('click', event => {
        if (event.target instanceof HTMLElement && event.target.closest('#reconnect')) sessionStorage.setItem('test-used-reconnect', 'yes');
      }, true);
    });
    await page.goto('/');
    await page.getByRole('button', { name: /Ếch thử/ }).tap();
    await deskReady(page);
    const id = 'les_00000000000000000001';
    const lessonApi = '/api/lessons/' + id;
    const lessonPath = '/?bai2=' + id;
    const response = await page.request.get(lessonApi);
    expect(response.ok()).toBe(true);
    const { lesson } = await response.json();
    const item = lesson.items.find(item => item.input === 'short');
    const text = `Bài làm thử ${mode} ${info.repeatEachIndex + 1}`;
    const saved = { ...input(text,crypto.randomUUID()), draftRevision: lesson.draftRevision,
      answers: { [item.id]: { answer: text } } };
    const storage = 'lh:lesson-draft:v2:demo-ech:' + id + ':submission';
    const writes = [];
    context.on('request', request => {
      if (new URL(request.url()).pathname === lessonApi + '/submissions' && request.method() === 'POST') {
        writes.push(request.postDataJSON());
      }
    });
    await page.goto(lessonPath);
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lh:lesson-reconnect-scope'))).toBe('v2:demo-ech:' + id);
    await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await records(page, { [storage]: envelope(saved) });
    const anotherTab = await context.newPage();
    await anotherTab.goto('/');
    await expect.poll(() => anotherTab.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByRole('status')).toContainText('Đang mất mạng.');
    await expect(page.getByText(saved.answers[item.id].answer, { exact: true })).toHaveCount(0);
    expect(await page.evaluate(key => !!localStorage.getItem(key), storage)).toBe(true);
    const cachedPaths = await page.evaluate(async () => (await Promise.all(
      (await caches.keys()).map(async key => (await (await caches.open(key)).keys()).map(request => new URL(request.url).pathname)),
    )).flat());
    expect(cachedPaths).not.toContain(lessonApi);
    expect(cachedPaths.some(path => path.startsWith(lessonApi + '/'))).toBe(false);
    await anotherTab.goto(lessonPath);
    await expect(anotherTab.getByRole('status')).toContainText('Đang mất mạng.');
    await expect(anotherTab.getByText(saved.answers[item.id].answer, { exact: true })).toHaveCount(0);
    expect(writes).toEqual([]);
    await page.bringToFront();
    const reconnect = page.getByRole('button', { name: 'Thử kết nối lại', exact: true });
    await expect(reconnect).toBeVisible();
    const reader = page.getByRole('region', { name: 'Tổng kết bài', exact: true });
    await context.setOffline(false);
    if (mode === 'automatic online event') await page.evaluate(() => setTimeout(() => dispatchEvent(new Event('online')),0));
    else await reconnect.tap();
    const submissionPath = lessonApi + '/submissions?clientSubmissionId=' + saved.clientSubmissionId;
    await expect.poll(async () => {
      const result = await page.request.get(submissionPath);
      return result.ok() ? (await result.json()).submission?.attempts?.find(attempt => attempt.item_id === item.id)?.answer : null;
    }).toBe(saved.answers[item.id].answer);
    await expect(reader.getByRole('heading', { name: 'Kết quả bài làm', exact: true })).toBeVisible();
    await expect(reader.getByText('Đã có kết quả bài làm.', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => sessionStorage.getItem('test-used-reconnect'))).toBe(mode === 'manual retry button' ? 'yes' : null);
    expect(await retryOfflineNavigation(page)).toBe('already-online');
    const submission = (await (await page.request.get(submissionPath)).json()).submission;
    expect(submission.id).toBeTruthy();
    await page.reload();
    await expect(page.locator('.lesson-flow')).toBeVisible();
    await expect(page.getByText('Đang cập nhật…', { exact: true })).toHaveCount(0);
    expect((await (await page.request.get(submissionPath)).json()).submission.id).toBe(submission.id);
    expect(writes).toEqual([saved]);
    console.log(`A1 ${info.project.name}: ${mode}, already-online no-op, persisted one submission`);
  });
});

test('A1 an in-flight reply stays scoped to the original learner', async ({ page, context }) => {
  const server = await fixture(page);
  const saved = input('Bài chỉ của Ếch');
  await records(page, { [server.storage + ':submission']: envelope(saved) });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  server.onPost = async route => {
    await held;
    return route.abort();
  };
  await page.goto(path);
  const summary = await openLessonSummary(page);
  await retrySubmission(summary);
  await expect.poll(() => server.requests.filter(r => r.method === 'POST').length).toBe(1);

  const switcher = await context.newPage();
  const selectProfile = async (label, profile) => {
    await switcher.getByRole('button', { name: 'Đổi người' }).tap();
    await switcher.getByRole("button", { name: "Chọn người học" }).tap();
    await Promise.all([
      switcher.waitForEvent('framenavigated', frame => frame === switcher.mainFrame()),
      switcher.getByRole('button', { name: label }).tap(),
    ]);
    await expect.poll(() => switcher.evaluate(() => localStorage.getItem('lh-offline-profile'))).toBe(profile);
  };
  await switcher.goto('/');
  await selectProfile(/Người học thử/, 'demo-adult');
  await switcher.goto(path);
  await expect(switcher.getByRole('button', { name: 'Bắt đầu bài' })).toBeVisible();
  await expect(switcher.getByText(saved.answers.i1.answer, { exact: true })).toHaveCount(0);
  await expect(switcher.getByRole('button', { name: 'Thử nộp lại' })).toHaveCount(0);
  release();

  await selectProfile(/Ếch thử/, 'demo-ech');
  await switcher.goto(path);
  await expect(checkSubmission(switcher)).toBeVisible();
  expect(server.requests.filter(r => r.method === 'POST')).toHaveLength(1);
  expect(server.history).toHaveLength(0);
});

test('A1 a guardian view skips even locally seeded work for the same lesson', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Quản trị thử/ }).tap();
  await page.getByLabel('Chọn sổ của người học').selectOption('demo-ech');
  await openBook(page, 'Deutsch');
  const link = nextReader(page);
  const id = new URL(await link.getAttribute('href'), page.url()).searchParams.get('bai2');
  const privateAnswer = input('Nháp chỉ có trên máy người học');
  await records(page, {
    ['lh:lesson-draft:v2:demo-ech:' + id + ':submission']: envelope(privateAnswer),
    ['lh:lesson-draft:v2:demo-admin:' + id + ':submission']: envelope(privateAnswer),
  });
  const writes = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/lessons/' + id + '/') && request.method() !== 'GET') writes.push(request.url());
  });
  await link.tap();
  await expect(page.getByText('Bạn đang xem bài của người học.')).toBeVisible();
  await expect(page.getByText(privateAnswer.answers.i1.answer, { exact: true })).toHaveCount(0);
  const summary = await openLessonSummary(page);
  await expect(summary.getByRole('button', { name: /Nộp bài|Thử nộp lại/ })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test('A1 restores two unsynced editors independently and requires a conflict choice', async ({ page, context }) => {
  const server = await fixture(page);
  server.state.draft = answer('Bản ban đầu');
  server.onPut = route => route.abort();
  const second = await context.newPage();
  const putDraft = () => server.requests.filter(r => r.endpoint === '/draft' && r.method === 'PUT');
  await Promise.all([page.goto(path), second.goto(path)]);
  await expect(field(page)).toHaveValue('Bản ban đầu');
  await expect(field(second)).toHaveValue('Bản ban đầu');
  await field(page).fill('Bài của thẻ thứ nhất');
  await field(second).fill('Bài của thẻ thứ hai');
  await Promise.all([page.reload(), second.reload()]);
  await expect(field(page)).toHaveValue('Bài của thẻ thứ nhất');
  await expect(field(second)).toHaveValue('Bài của thẻ thứ hai');

  server.onPut = (route, data) => {
    if (data.revision !== server.state.draftRevision) {
      return route.fulfill({ status: 409, json: { code: 'revision_conflict', error: 'Bản nháp đã thay đổi.' } });
    }
    Object.assign(server.state, { draftRevision: data.revision + 1, draft: data.answers });
    return route.fulfill({ json: { revision: server.state.draftRevision } });
  };
  await second.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(second.getByText('Đã lưu nháp', { exact: true })).toBeVisible();
  await page.clock.install();
  const writesBeforeChoice = putDraft().length;
  await page.reload();
  await expect(field(page)).toHaveValue('Bài của thẻ thứ nhất');
  await page.getByText('So sánh hai bản bài làm').tap();
  await page.clock.runFor(1000);
  expect(putDraft()).toHaveLength(writesBeforeChoice);
  expect(server.state.draft).toEqual(answer('Bài của thẻ thứ hai'));
  const savedChoice = lessonResponse(page, '/draft', 'PUT');
  page.once('dialog', dialog => dialog.accept());
  const choice = async () => {
    await page.getByRole('button', { name: 'Dùng bản trên máy này' }).tap();
    await expect(page.getByText('So sánh hai bản bài làm')).toHaveCount(0);
    await page.clock.runFor(1000);
  };
  const [response] = await Promise.all([savedChoice, choice()]);
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ revision: 8, answers: answer('Bài của thẻ thứ nhất') });
  expect(await response.json()).toEqual({ revision: 9 });
  await expect.poll(() => server.state.draft).toEqual(answer('Bài của thẻ thứ nhất'));
  await expect(page.getByText('Đã lưu nháp', { exact: true })).toBeVisible();
});

test('A1 a confirmed correction survives reload when rejected-envelope writes fail', async ({ page }) => {
  const server = await fixture(page);
  const rejected = input('Bản bị từ chối');
  await records(page, { [server.storage + ':submission']: envelope(rejected) });
  server.onPost = route => route.fulfill({ status: 422, json: { error: 'Hãy sửa bài làm.' } });
  await page.goto(path);
  await page.evaluate(key => {
    for (const method of ['setItem', 'removeItem']) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (item, ...args) {
        if (this === localStorage && item.startsWith(key)) throw new DOMException('Synthetic storage failure', 'QuotaExceededError');
        return original.call(this, item, ...args);
      };
    }
  }, server.storage);
  const summary = await openLessonSummary(page);
  const [rejection] = await Promise.all([
    lessonResponse(page, '/submissions', 'POST'),
    retrySubmission(summary),
  ]);
  expect(rejection.status()).toBe(422);
  expect(rejection.request().postDataJSON()).toEqual(rejected);
  expect(await rejection.json()).toEqual({ error: 'Hãy sửa bài làm.' });
  await expect(summary.getByRole('alert').filter({ hasText: 'Hãy sửa bài làm.' })).toBeVisible();
  await expect(summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ })).toBeEnabled();
  expect(server.history).toEqual([]);
  expect(server.state.draftRevision).toBe(7);
  await summary.getByRole('button', { name: /^Câu 1/ }).tap();
  await expect(field(page)).toBeEditable();
  await expect(field(page)).toHaveValue('Bản bị từ chối');
  await field(page).fill('Bản đã sửa');
  await expect(page.getByText('Đã lưu nháp', { exact: true })).toBeVisible();
  expect(server.requests.filter(r => r.method === 'PUT')).toEqual([
    expect.objectContaining({ endpoint: '/draft', data: { revision: 7, answers: answer('Bản đã sửa') } }),
  ]);
  expect(await page.evaluate(key => localStorage.getItem(key + ':submission'), server.storage)).toBe(envelope(rejected));
  await page.reload();
  await expect(field(page)).toHaveValue('Bản đã sửa');
  await expect(page.getByText('So sánh hai bản bài làm')).toHaveCount(0);
  expect(server.state.draft).toEqual(answer('Bản đã sửa'));
});

for (const inline of [true, false]) {
  test('A1 retries the original scoped envelope ' + (inline ? 'with' : 'without') + ' inline answers', async ({ page }) => {
    const server = await fixture(page);
    const saved = { ...input('Câu được chọn'), stage: 'practice', itemIds: ['i1'] };
    if (!inline) delete saved.answers;
    server.state.draft = answer('Nháp dùng cho lượt nộp');
    await records(page, { [server.storage + ':submission']: envelope(saved) });
    let count = 0;
    server.onPost = (route, data) => {
      if (++count === 1) return route.abort();
      expect(data).toEqual(saved);
      const entry = received({ ...data, answers: data.answers ?? server.state.draft });
      return route.fulfill({ json: { ...server.state, submission: entry } });
    };
    await page.goto(path);
    await retrySubmission(await openLessonSummary(page));
    await expect(checkSubmission(await openLessonSummary(page))).toBeVisible();
    await page.reload();
    await retrySubmission(await openLessonSummary(page));
    await expect.poll(() => server.requests.filter(r => r.endpoint === '/submissions').map(r => [r.method, r.key ?? r.data.clientSubmissionId]))
      .toEqual([['GET', saved.clientSubmissionId], ['GET', saved.clientSubmissionId], ['POST', saved.clientSubmissionId], ['GET', saved.clientSubmissionId], ['GET', saved.clientSubmissionId], ['POST', saved.clientSubmissionId]]);
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key + ':submission'), server.storage)).toBeNull();
  });
}
