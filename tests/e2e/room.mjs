import { expect } from '@playwright/test';

export const deskMinutes = page => page.getByRole('region', { name: 'Thời gian học hôm nay và bài đã hoàn thành tuần này' }).getByText('Đã học hôm nay', { exact: true });
export const lessonWork = page => page.getByRole('region', { name: 'Bài cần học' });
export const nextReader = page => lessonWork(page).locator('a[href^="/?bai2="]').first();

export async function deskReady(page) {
  await expect(deskMinutes(page)).toBeVisible();
}

export async function openShelf(page) {
  const tab = page.getByRole('navigation', { name: 'Điều hướng chính' }).getByRole('link', { name: 'Tủ sách', exact: true });
  if (await tab.getAttribute('aria-current') !== 'page') await tab.click();
  await expect(page.getByRole('heading', { name: 'Tủ sách', exact: true })).toBeVisible();
}

export async function openBook(page, title) {
  await openShelf(page);
  await page.getByRole('link', { name: 'Mở sổ ' + title, exact: true }).click();
}

export async function openNotebookSettings(page) {
  await page.getByRole('button', {name:'Hồ sơ học',exact:true}).click();
  await page.getByRole('dialog',{name:'Hồ sơ học'}).getByRole('link',{name:'Mục tiêu và cài đặt sổ',exact:true}).click();
}

export async function openReader(page, title = 'Deutsch') {
  await openBook(page, title);
  await nextReader(page).click();
}

export async function revealOtherLessons(page) {
  const panel = lessonWork(page).locator('details').filter({ has: page.locator('summary').filter({ hasText: /^Bài khác trong sổ$/ }) });
  if (await panel.count() && await panel.getAttribute('open') === null) await panel.locator('summary').click();
}
