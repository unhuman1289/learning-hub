import { deskReady, lessonWork, openBook } from './room.mjs';
import { test, expect } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

test.beforeEach(async ({ context }) => {
  await context.route('**/api/ambient*', route => route.fulfill({ json: { weather: null, moon: null } }));
});

const activePage = page => page.locator('.lesson-flow-window-page[data-active]');

async function openDemoDesk(page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
}

function readerPath(url) {
  return /^\/api\/lessons\/les_[0-9a-f]{20}$/.test(url.pathname) && url.searchParams.get('view') === 'reader';
}

test('Bàn học không mở bài trực tiếp; Sổ học ưu tiên sửa bài trước nháp chỉ có mã mẫu', async ({ page }) => {
  const codeId = 'les_00000000000000000001';
  const starter = '  // Your code\n';
  await page.addInitScript(({ codeId, starter }) => {
    localStorage.setItem('lh:lesson-draft:v2:demo-ech:' + codeId, JSON.stringify({
      expiresAt: Date.now() + 60_000,
      draft: JSON.stringify({ revision: 0, answers: { i1: { answer: starter } } }),
    }));
  }, { codeId, starter });
  await openDemoDesk(page);
  await expect(page.getByRole('main').getByRole('link')).toHaveCount(0);
  const data = await (await page.request.get('/api/today')).json();
  const base = data.items.find(item => item.lessonId && item.subjectTitle === 'Deutsch');
  const winner = { ...base, category: 'correction', hasDraft: false };
  const unstartedCode = { ...base, id: codeId, lessonId: codeId, category: 'new', hasDraft: false, codeStarters: { i1: starter } };
  const review = { ...base, id: 'due:' + base.subjectId, lessonId: null, category: 'review', title: 'Ôn thử' };
  await page.route(url => url.pathname === '/api/subjects/' + base.subjectId && url.searchParams.get('view') === 'book', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), today: [review, winner, unstartedCode] } });
  });
  await openBook(page, 'Deutsch');
  const target = '/?bai2=' + winner.lessonId + '&xem=sua';
  const today = lessonWork(page);
  await expect(today.getByRole('link', { name: /Sửa bài/ })).toHaveAttribute('href', target);
  await today.getByRole('link', { name: /Sửa bài/ }).press('Enter');
  await expect(page).toHaveURL(url => url.search === new URL(target, url).search);
  await page.goBack();
  await expect(today.getByRole('link', { name: /Sửa bài/ })).toBeFocused();
});

test('tải trước giữ đúng câu sau tải lại và khóa ghi đến khi xác nhận', async ({ page }) => {
  const reads = [];
  page.on('request', request => { if (readerPath(new URL(request.url()))) reads.push(request.url()); });
  await openDemoDesk(page);
  await openBook(page, 'Deutsch');
  const link = lessonWork(page).locator('a[href*="bai2="]').first();
  const target = new URL(await link.getAttribute('href'), page.url()).searchParams.get('bai2');
  const payload = await (await page.request.get('/api/lessons/' + target)).json();
  const itemIndex = payload.lesson.items.findLastIndex(item => item.input === 'short' || item.input === 'long');
  expect(itemIndex).toBeGreaterThan(0);
  const { id } = payload.lesson;
  const item = payload.lesson.items[itemIndex];
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.prefetchedLesson)).toBe(id);
  expect(reads).toEqual([]);
  await page.goto('/?bai2=' + id);
  const review = await openLessonSummary(page);
  await review.getByRole('button', { name: new RegExp('^Câu ' + (itemIndex + 1) + ' ') }).tap({ timeout: 5000 });
  const field = activePage(page).locator('#answer-' + item.id);
  await expect(field).toBeEnabled();
  await field.focus({ timeout: 5000 });
  await expect.poll(() => page.evaluate(lesson => {
    const key = 'lh:lesson-position:' + JSON.stringify(['demo-ech', null, lesson]);
    return JSON.parse(localStorage.getItem(key) ?? 'null')?.position;
  }, id)).toBe('item:' + item.id);
  await page.goto('/');
  await openBook(page, 'Deutsch');
  await expect(lessonWork(page).locator(`a[href*="bai2=${id}"]`)).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.prefetchedLesson)).toBe(id);
  const writes = [];
  page.on('request', request => {
    if (/^\/api\/lessons\//.test(new URL(request.url()).pathname) && request.method() !== 'GET') writes.push(request.url());
  });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const verify = url => readerPath(url) && url.pathname.endsWith('/' + id);
  await page.route(verify, async route => { await held; await route.continue(); });
  try {
    await lessonWork(page).locator(`a[href*="bai2=${id}"]`).tap();
    await expect(page.getByText('Đang mở bài…')).toBeVisible();
    await expect(field).toHaveCount(0);
    await expect(page.locator('.lesson-flow')).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally { release(); }
  await expect(field).toBeEnabled();
  await page.reload();
  await expect(field).toBeEnabled();
  expect(writes).toEqual([]);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('cảnh báo khi cả nháp trên máy và autosave đều thất bại', async ({ page }) => {
  await page.route('**/api/lessons/*/draft', route => route.abort());
  await openDemoDesk(page);
  const id = 'les_00000000000000000001';
  await page.evaluate(lesson => {
    const key = 'lh:lesson-position:' + JSON.stringify(['demo-ech', null, lesson]);
    localStorage.setItem(key, JSON.stringify({ position: 'item:i2', expiresAt: Date.now() + 60_000 }));
  }, id);
  await page.goto('/?bai2=' + id);
  const field = activePage(page).locator('#answer-i2');
  await expect(field).toBeEnabled();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('lh:lesson-draft:')) throw new DOMException('Mock full browser storage', 'QuotaExceededError');
      return set.call(this, key, value);
    };
  });
  await field.fill('Nháp kiểm thử');
  await expect(activePage(page).getByText('Chưa lưu, đừng đóng trang', { exact: true })).toBeVisible();
  await expect(page.getByRole('alert').getByText('Mất kết nối.', { exact: true })).toBeVisible();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Nháp kiểm thử');
  const summary = await openLessonSummary(page);
  await expect(summary.locator('.notebook-primary')).toHaveCount(1);
  await expect(summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ })).toBeEnabled();
});

test('rà bài trống, giữ nháp và sửa sau khi nộp thiếu bằng đúng mã', async ({ page }) => {
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    return url.hostname === '127.0.0.1' ? route.fallback() : route.abort();
  });
  await openDemoDesk(page);
  const id = 'les_00000000000000000004';
  const api = '/api/lessons/' + id;
  const { lesson } = await (await page.request.get(api)).json();
  const total = lesson.items.length;
  const requests = [];
  await page.route('**' + api + '/submissions', async route => {
    if (route.request().method() === 'POST') {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) return route.abort();
    }
    await route.continue();
  });

  await page.goto('/?bai2=' + id);
  await page.getByRole('button', { name: 'Bắt đầu bài', exact: true }).press('Enter');
  const review = page.getByRole('region', { name: 'Tổng kết bài' });
  // Wait for the first page turn before switching tabs. The next-page
  // button here advances to question two, not the summary.
  await expect(activePage(page).locator('[data-question-number="1"]')).toBeFocused();
  await expect(page.locator('html')).not.toHaveAttribute('data-lesson-turn');
  await page.getByRole('navigation', { name: 'Điều hướng bài học' })
    .getByRole('button', { name: 'Tổng kết', exact: true }).press('Enter');
  await expect(review).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-lesson-turn');
  await expect(review.getByText('Đã trả lời 0/' + total + ' câu.')).toBeVisible();
  await expect(review.getByRole('button', { name: /^Nộp bài/ })).toHaveCount(0);
  await review.getByRole('button', { name: 'Làm bài' }).press('Enter');
  await expect(activePage(page).locator('[data-question-number="1"]')).toBeFocused();
  expect(requests).toEqual([]);

  await activePage(page).getByRole('button', { name: 'Câu tiếp', exact: true }).press('Enter');
  await expect(activePage(page).locator('[data-question-number="2"]')).toBeFocused();
  await expect(activePage(page).locator('[data-question-number]')).toHaveCount(1);
  const field = activePage(page).locator('#answer-i2');
  await field.fill('Lena kochen.');
  await field.press('End');
  await field.press('ArrowLeft');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Lena kochen.');
  await page.setViewportSize({ width: 320, height: 440 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await expect.poll(async () => (await (await page.request.get(api)).json()).lesson.draft.i2?.answer).toBe('Lena kochen.');

  await page.reload();
  await expect(field).toHaveValue('Lena kochen.');
  await page.getByRole('navigation', { name: 'Điều hướng bài học' }).getByRole('button', { name: 'Tổng kết', exact: true }).tap();
  expect(requests).toEqual([]);
  const partial = review.getByRole('button', { name: 'Nộp bài · còn ' + (total - 1) + ' câu trống', exact: true });
  await expect(review.getByText('Đã trả lời 1/' + total + ' câu.')).toBeVisible();
  await partial.tap();
  await review.getByRole('button', { name: 'Kiểm tra lượt nộp', exact: true }).tap();
  await review.getByRole('button', { name: 'Thử nộp lại', exact: true }).tap();
  await expect(review.getByText('Đã có kết quả bài làm.')).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  const first = (await (await page.request.get(api + '/feedback')).json()).submissions;
  expect(first).toHaveLength(1);
  expect(first[0].attempts).toEqual([expect.objectContaining({ item_id: 'i2', answer: 'Lena kochen.', result: 'incorrect' })]);

  await review.getByRole('button', { name: /^Sửa câu chưa đúng/ }).tap();
  await expect(field).toHaveValue('Lena kochen.');
  await field.fill('Lena kann heute Suppe kochen.');
  await expect(activePage(page).getByText('Lời phê lần nộp trước')).toBeVisible();
  await page.getByRole('navigation', { name: 'Điều hướng bài học' }).getByRole('button', { name: 'Tổng kết', exact: true }).tap();
  const correctedRow = review.getByRole('button', { name: /^Câu 2 ·/ });
  await expect(correctedRow).toBeVisible();
  await expect(correctedRow).toHaveAccessibleName(/^Câu 2 · .*SỬA LẠI · Có bản sửa chưa nộp$/);
  await partial.tap();
  await expect(correctedRow).toBeVisible();
  await expect(correctedRow.locator('strong')).toHaveText('ĐÚNG ·');
  expect(requests).toHaveLength(3);
  expect(requests[2].clientSubmissionId).not.toBe(requests[0].clientSubmissionId);
  const final = (await (await page.request.get(api + '/feedback')).json()).submissions;
  expect(final[0].attempts).toEqual([expect.objectContaining({ item_id: 'i2', answer: 'Lena kann heute Suppe kochen.', result: 'correct' })]);
  expect(final[1].id).toBe(first[0].id);
  expect(final[1].attempts[0]).toMatchObject({ result: 'incorrect' });
});
