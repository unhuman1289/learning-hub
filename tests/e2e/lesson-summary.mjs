import { expect } from '@playwright/test';

export async function openLessonSummary(page) {
  const summary = page.getByRole('region', { name: 'Tổng kết bài' });
  const control = page.getByRole('navigation', { name: 'Điều hướng bài học' }).getByRole('button', { name: 'Tổng kết', exact: true });
  await expect(control).toBeVisible();
  if (!await summary.isVisible()) await control.click();
  await expect(summary).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-lesson-turn');
  return summary;
}
