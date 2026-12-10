import { test, expect } from '@playwright/test';

const id = 'sub_10000000000000000099';

test('German notebook settings carry no listening knob; opening them never writes or asks for the mic', async ({ page }) => {
  await page.addInitScript(() => {
    window.fixtureMicRequests = 0;
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => {
      window.fixtureMicRequests++;
      throw Error('Microphone was requested');
    } } });
  });
  await page.context().route('**/*', route => {
    const url = new URL(route.request().url());
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) return route.abort();
    return url.pathname === '/api/ambient' ? route.fulfill({ status: 503, body: '' }) : route.continue();
  });
  const writes = [];
  page.on('request', request => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname.startsWith('/api/subjects')) writes.push(request.method() + ' ' + request.url());
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Người học thử' }).tap();
  await expect(page.getByRole('region', { name: 'Bài tiếp theo' })).toBeVisible();

  const book = await page.request.get('/api/subjects/' + id + '?view=book');
  expect(book.ok(), await book.text()).toBe(true);
  const data = await book.json();
  expect(data.subject).toMatchObject({ title: 'Deutsch nghe thử', status: 'active', learningPurpose: 'language', targetLanguage: 'de-DE' });
  expect(data).not.toHaveProperty('listeningCompetency');

  await page.goto('/?sach=' + id + '&trang=cai-dat');
  const dialog = page.getByRole('dialog', { name: 'Cài đặt sổ' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Mục tiêu', exact: true })).toHaveValue('Học tiếng Đức để giao tiếp hằng ngày');
  await expect(dialog.getByRole('button', { name: /Nghe hiểu/ })).toHaveCount(0);
  await expect(dialog.getByText(/kỹ năng Nghe hiểu/)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

  const origin = new URL(page.url()).origin;
  const removed = await page.request.post('/api/subjects/' + id + '/listening-competency', { headers: { origin }, data: { revision: 0 } });
  expect(removed.ok()).toBe(false);
  const after = await (await page.request.get('/api/subjects/' + id + '?view=book')).json();
  expect(after.subject.revision).toBe(data.subject.revision);
  expect(writes).toEqual([]);
  expect(await page.evaluate(() => window.fixtureMicRequests)).toBe(0);
});
