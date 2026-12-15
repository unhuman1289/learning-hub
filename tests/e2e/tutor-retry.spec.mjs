import { expect, test } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';
import { deskReady } from './room.mjs';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce', actionTimeout: 10_000 });

test('Hỏi Bột marks a correct retry as assisted after reload', async ({ page }) => {
  const lessonId = 'les_00000000000000000001';
  const api = '/api/lessons/' + lessonId;
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const answer = active.locator('#answer-i2');
  const openQuestion = async () => {
    await page.goto('/?bai2=' + lessonId);
    await expect(active).toBeVisible();
    if (!await answer.isVisible()) {
      const summary = await openLessonSummary(page);
      await summary.getByRole('button', { name: /^Câu 2(?:\s|$)/ }).tap();
    }
    await expect(answer).toBeVisible();
  };
  const submit = async () => {
    const summary = await openLessonSummary(page);
    const posted = page.waitForResponse(r => r.url().endsWith(api + '/submissions') && r.request().method() === 'POST');
    await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
    const response = await posted;
    expect(response.ok()).toBe(true);
    return { ...(await response.json()).submission, key: response.request().postDataJSON().clientSubmissionId };
  };
  await openQuestion();
  await answer.fill('Ich weiß nicht.');
  const miss = await submit();
  expect(miss.attempts).toEqual([expect.objectContaining({
    item_id: 'i2', result: 'incorrect', support: 'none', correction: null, correctionHidden: true,
  })]);
  await openQuestion();
  await page.getByRole('button', { name: 'Hỏi Bột' }).tap();
  const panel = page.getByRole('dialog', { name: 'Trò chuyện với Bột' });
  await panel.getByRole('button', { name: /^Câu 2(?: · đang mở)?$/ }).tap();
  await panel.getByRole('textbox', { name: 'Câu hỏi cho Bột' }).fill('Nên bắt đầu thế nào?');
  await panel.getByRole('button', { name: 'Gửi' }).tap();
  await expect(panel.getByText(/Sau Modalverb, động từ cuối câu ở dạng nào/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Gửi' })).toBeVisible();
  await openQuestion();
  await page.getByRole('button', { name: 'Hỏi Bột' }).tap();
  await expect(panel.getByText(/Sau Modalverb, động từ cuối câu ở dạng nào/)).toBeVisible();
  await panel.getByRole('button', { name: /Đóng/ }).tap();
  await answer.fill('Lena kann heute Suppe kochen.');
  const retry = await submit();
  expect(retry.attempts).toEqual([expect.objectContaining({
    item_id: 'i2', result: 'correct', support: 'hint1', strength: 'E1', retry_of: miss.attempts[0].id,
  })]);
  const history = await (await page.request.get(api + '/submissions?clientSubmissionId=' + miss.key)).json();
  expect(history.submission.attempts[0]).toMatchObject({
    id: miss.attempts[0].id, result: 'incorrect', support: 'none', correction: null, correctionHidden: true,
  });
});
