import { test, expect } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' });

const activePage = page => page.locator('.lesson-flow-window-page[data-active]');
const desk = page => page.getByRole('region', { name: 'Bài tiếp theo' });

async function openDemoDesk(page) {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await expect(desk(page).locator('a.notebook-primary')).toBeVisible();
}

function readerPath(url) {
  return /^\/api\/lessons\/les_[0-9a-f]{20}$/.test(url.pathname) && url.searchParams.get('view') === 'reader';
}

test('Bàn học và Sổ học ưu tiên sửa bài khi nháp chỉ có mã mẫu', async ({ page }) => {
  let subjectId, winner, unstartedCode;
  const codeId = 'les_00000000000000000001';
  const starter = '  // Your code\n';
  await page.addInitScript(({ codeId, starter }) => {
    localStorage.setItem('lh:lesson-draft:v2:demo-ech:' + codeId, JSON.stringify({
      expiresAt: Date.now() + 60_000,
      draft: JSON.stringify({ revision: 0, answers: { i1: { answer: starter } } }),
    }));
  }, { codeId, starter });
  await page.route(url => url.pathname === '/api/today', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const base = data.items.find(item => item.lessonId);
    subjectId = base.subjectId;
    winner = { ...base, category: 'correction', hasDraft: false };
    unstartedCode = { ...base, id: codeId, lessonId: codeId, category: 'new', hasDraft: false, codeStarters: { i1: starter } };
    const review = { ...base, id: 'due:' + subjectId, lessonId: null, category: 'review', title: 'Ôn thử' };
    await route.fulfill({ response, json: { ...data, items: [review, winner, unstartedCode] } });
  });
  await openDemoDesk(page);
  const target = await desk(page).getByRole('link', { name: 'Sửa bài' }).getAttribute('href');
  expect(target).toContain('&xem=sua');
  await page.route(url => url.pathname === '/api/subjects/' + subjectId && url.searchParams.get('view') === 'book', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), today: [winner, unstartedCode] } });
  });
  await page.goto('/?sach=' + subjectId);
  const today = page.getByRole('region', { name: 'Hôm nay' });
  await expect(today.getByRole('link', { name: 'Sửa bài' })).toHaveAttribute('href', target);
  await today.getByRole('link', { name: 'Sửa bài' }).press('Enter');
  await expect(page).toHaveURL(url => url.search === new URL(target, url).search);
  await page.goBack();
  await expect(today.getByRole('link', { name: 'Sửa bài' })).toBeVisible();
});

test('tải trước giữ đúng câu sau tải lại và khóa ghi đến khi xác nhận', async ({ page }) => {
  const prefetched = page.waitForResponse(response => readerPath(new URL(response.url())) && response.ok());
  await openDemoDesk(page);
  const payload = await (await prefetched).json();
  const itemIndex = payload.lesson.items.findLastIndex(item => item.input === 'short' || item.input === 'long');
  expect(itemIndex).toBeGreaterThan(0);
  const { id } = payload.lesson;
  const item = payload.lesson.items[itemIndex];
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.prefetchedLesson)).toBe(id);
  await desk(page).locator(`a[href*="bai2=${id}"]`).tap();
  const field = activePage(page).locator('#answer-' + item.id);
  if (!(await field.isVisible())) {
    const start = page.getByRole('button', { name: 'Bắt đầu bài', exact: true });
    if (await start.isVisible()) await start.tap();
    for (let turn = 0; turn < payload.lesson.items.length && !(await field.isVisible()); turn++)
      await page.getByRole('button', { name: /^Trang sau: Câu/ }).tap();
  }
  await expect(field).toBeEnabled();
  await field.focus();
  await expect.poll(() => page.evaluate(lesson => {
    const key = 'lh:lesson-position:' + JSON.stringify(['demo-ech', null, lesson]);
    return JSON.parse(localStorage.getItem(key) ?? 'null')?.position;
  }, id)).toBe('item:' + item.id);
  const loadedAgain = page.waitForResponse(response => readerPath(new URL(response.url())) && response.ok());
  await page.goto('/');
  await expect(desk(page).locator(`a[href*="bai2=${id}"]`)).toBeVisible();
  await loadedAgain;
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
    await desk(page).locator(`a[href*="bai2=${id}"]`).tap();
    await expect(field).toBeDisabled();
    await expect(page.getByText('Đang cập nhật…')).toBeVisible();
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
  await expect(summary.getByRole('button', { name: 'Nộp bài', exact: true })).toBeEnabled();
});
