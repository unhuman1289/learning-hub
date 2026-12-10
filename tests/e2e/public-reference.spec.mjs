import { expect, test } from '@playwright/test';

test('Tri thức shows the default public references to admins only, with no approval step', async ({ page, baseURL }) => {
  const local = new URL(baseURL);
  expect(['localhost', '127.0.0.1']).toContain(local.hostname);
  const headers = { origin: local.origin };
  const profile = data => page.request.post('/api/profiles', { headers, data });

  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await expect(page.getByRole('region', { name: 'Bài tiếp theo' })).toBeVisible();
  expect((await page.request.get('/api/admin/knowledge')).status()).toBe(403);
  await page.goto('/?trang=quan-tri');
  await expect(page.getByText('Trang này chỉ dành cho quản trị viên.')).toBeVisible();

  expect((await profile({ action: 'select', id: 'demo-admin' })).status()).toBe(200);
  expect((await profile({ action: 'manage' })).status()).toBe(200);
  await page.goto('/?trang=quan-tri');
  await page.getByRole('button', { name: 'Tri thức', exact: true }).tap();
  await expect(page.getByRole('heading', { name: 'Tri thức' })).toBeFocused();
  const catalog = page.getByText('Nguồn công khai mặc định', { exact: true });
  await expect(catalog).toBeVisible();
  await catalog.tap();
  await expect(page.getByText(/Dùng cho mọi hồ sơ khi bài khớp/)).toBeVisible();
  for (const title of ['Deutsch üben', 'HSK Level 1', 'Present simple', 'More Control Flow Tools', 'Control Flow'])
    await expect(page.getByRole('link', { name: title, exact: true })).toBeVisible();
  await expect(page.getByText(/Thêm gói nguồn|Cho phép|đủ 18 tuổi/)).toHaveCount(0);
  // No owner binding on the demo worker: nobody can stop or restore from the app.
  await expect(page.getByRole('button', { name: 'Tạm dừng tất cả' })).toHaveCount(0);
  const coverage = page.getByText('Phạm vi nguồn tri thức', { exact: true });
  await coverage.tap();
  await expect(page.getByText(/Cần xác nhận|Chưa có xác nhận/)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
