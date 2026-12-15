import { expect, test } from '@playwright/test';
import { openLessonSummary } from './lesson-summary.mjs';
import { deskReady } from './room.mjs';

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce', actionTimeout: 10_000 });

test('only confirmed Hỏi Bột marks a retry as assisted and survives reload', async ({ page }, info) => {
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
  const help = active.getByRole('button', {name:'Trợ giúp',exact:true});
  const panel = page.getByRole('dialog');
  const openTutor = async () => {
    await help.press('Enter');
    await expect(panel.getByRole('heading', {name:'Trợ giúp · Câu 2'})).toBeFocused();
    await panel.getByRole('button', {name:'Hỏi Bột',exact:true}).tap();
    await expect(panel.getByRole('heading', {name:'Hỏi Bột · Câu 2'})).toBeFocused();
  };
  const ask = async () => {
    const composer = panel.getByRole('textbox', { name: 'Câu hỏi cho Bột' });
    await composer.fill('Nên bắt đầu thế nào?');
    await page.evaluate(() => {
      const viewport = window.visualViewport;
      if (!viewport) return;
      Object.defineProperty(viewport,'height',{configurable:true,value:360});
      viewport.dispatchEvent(new Event('resize'));
    });
    await expect(composer).toBeFocused();
    expect(await panel.evaluate(dialog => {
      const box = dialog.getBoundingClientRect();
      const input = dialog.querySelector('textarea').getBoundingClientRect();
      return box.bottom <= 361 && input.top >= box.top && input.bottom <= box.bottom;
    })).toBe(true);
    await page.evaluate(() => {
      const viewport = window.visualViewport;
      if (!viewport) return;
      Reflect.deleteProperty(viewport,'height');
      viewport.dispatchEvent(new Event('resize'));
    });
    await panel.getByRole('button', { name: 'Gửi' }).tap();
    await expect(panel.getByText(/Sau Modalverb, động từ cuối câu ở dạng nào/).last()).toBeVisible();
    await expect(panel.getByRole('button', {name:'Tôi đã dùng gợi ý'})).toBeVisible();
  };
  const selectQuestion = async () => {
    await answer.focus();
    await expect(answer).toBeFocused();
  };
  await openQuestion();
  await answer.fill('Ich weiß nicht.');
  await selectQuestion();
  await openTutor();
  await ask();
  await panel.getByRole('button', {name:'Tôi đã dùng gợi ý'}).tap();
  await expect(panel.getByRole('button', {name:'Huỷ'})).toBeFocused();
  await panel.getByRole('button', {name:'Huỷ'}).tap();
  await expect(panel.getByRole('button', {name:'Tôi đã dùng gợi ý'})).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(help).toBeFocused();
  const miss = await submit();
  expect(miss.attempts).toEqual([expect.objectContaining({
    item_id: 'i2', result: 'incorrect', support: 'none', tutor_evidence:'none', correction: null, correctionHidden: true,
  })]);
  await openQuestion();
  await selectQuestion();
  await openTutor();
  await expect(panel.getByRole('button', {name:'Tôi đã dùng gợi ý'})).toHaveCount(0);
  await ask();
  await panel.getByRole('button', {name:'Tôi đã dùng gợi ý'}).tap();
  await page.screenshot({path:info.outputPath('help-confirm.png')});
  const receiptUrl = api + '/tutor';
  const confirmButton = panel.getByRole('button', {name:'Ghi nhận',exact:true});
  const readTurns = async () => (await (await page.request.get(receiptUrl)).json()).turns;
  const interrupted = [];
  await page.route('**'+ receiptUrl, async route => {
    interrupted.push(route.request().method());
    await route.abort();
  }, {times:2});
  await confirmButton.tap();
  await expect(panel.getByRole('alert')).toHaveText('Chưa xác nhận được việc dùng gợi ý. Hãy thử ghi nhận lại.');
  expect(interrupted).toEqual(['POST','GET']);
  expect((await readTurns()).at(-1).confirmed_at).toBeNull();
  await expect(panel.getByText('Đã ghi nhận dùng gợi ý.')).toHaveCount(0);

  const committed = [];
  await page.route('**'+ receiptUrl, async route => {
    const response = await route.fetch();
    if (route.request().method()==='POST') {
      expect(response.status()).toBe(200);
      committed.push(await response.json());
      await route.abort();
    } else await route.fulfill({response});
  }, {times:2});
  await confirmButton.tap();
  await expect(panel.getByText('Đã ghi nhận dùng gợi ý.')).toBeFocused();
  expect(committed).toEqual([{confirmed_at:expect.any(String)}]);
  const turn = (await readTurns()).at(-1);
  expect(turn.confirmed_at).toBe(committed[0].confirmed_at);
  const replay = await page.request.post(receiptUrl, {
    headers:{origin:new URL(page.url()).origin},data:{turnId:turn.id},
  });
  expect(await replay.json()).toEqual(committed[0]);
  await openQuestion();
  await selectQuestion();
  await openTutor();
  await expect(panel.getByText('Đã ghi nhận dùng gợi ý.')).toBeVisible();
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

test('late solution remains visible but submitting a sibling keeps the correct result', async ({page}) => {
  const lessonId = 'les_00000000000000000002';
  const api = '/api/lessons/' + lessonId;
  await page.goto('/');
  await page.getByRole('button', {name:/Ếch thử/}).tap();
  await deskReady(page);
  await page.goto('/?bai2='+ lessonId);
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const jump = async number => {
    const summary = await openLessonSummary(page);
    await summary.getByRole('button',{name:new RegExp(`^Câu ${number}(?:\\s|$)`)}).tap();
  };
  const submit = async () => {
    const summary = await openLessonSummary(page);
    const posted = page.waitForResponse(r=>r.url().endsWith(api+'/submissions') && r.request().method()==='POST');
    await summary.getByRole('button',{name:/^Nộp bài(?: · còn \d+ câu trống)?$/}).tap();
    const response = await posted;
    expect(response.ok()).toBe(true);
    return {submission:(await response.json()).submission,key:response.request().postDataJSON().clientSubmissionId};
  };
  const reveal = async () => {
    await active.getByRole('button',{name:'Trợ giúp',exact:true}).press('Enter');
    const help = page.getByRole('dialog');
    await help.getByRole('button',{name:'Xem đáp án'}).tap();
    await help.getByRole('button',{name:'Mở đáp án'}).tap();
    await expect(help.getByText('Đã xem lời giải',{exact:true})).toBeVisible();
    await page.keyboard.press('Escape');
  };
  await jump(2);
  await active.locator('#answer-i2').fill('Wo');
  const first = await submit();
  expect(first.submission.attempts).toEqual([expect.objectContaining({item_id:'i2',result:'correct',score:1,support:'none'})]);
  await jump(2);
  await reveal();
  const summary = await openLessonSummary(page);
  const result = summary.getByRole('button',{name:/^Câu 2(?:\s|$)/});
  await expect(result).toContainText('ĐÚNG');
  await expect(result).not.toContainText('Có bản sửa chưa nộp');
  await expect(summary.getByRole('button',{name:/^Nộp bài/})).toHaveCount(0);
  await jump(1);
  await active.locator('#answer-i1').fill('Wie');
  const next = await submit();
  expect(next.submission.attempts.map(attempt=>attempt.item_id)).toEqual(['i1']);
  const history = await (await page.request.get(api+'/submissions?clientSubmissionId='+first.key)).json();
  expect(history.submission.attempts).toEqual(first.submission.attempts);
  await page.reload();
  await jump(2);
  await expect(active.getByText('Đã xem lời giải',{exact:true})).toBeVisible();
});

test('the help sheet hides answer text until reveal, keeps evidence and restores focus', async ({page,browserName},info) => {
  const id = 'les_00000000000000000001';
  const reader = '/api/lessons/' + id + '?view=reader';
  await page.goto('/');
  await page.getByRole('button',{name:/Ếch thử/}).tap();
  await deskReady(page);
  await page.goto('/?bai2='+id);
  const active = page.locator('.lesson-flow-window-page[data-active]');
  const summary = await openLessonSummary(page);
  await summary.getByRole('button',{name:/^Câu 3(?:\s|$)/}).tap();
  await active.locator('#answer-i3').focus();
  const trigger = active.getByRole('button',{name:'Trợ giúp',exact:true});
  const panel = page.getByRole('dialog');
  const readItem = async () => (await (await page.request.get(reader)).json()).lesson.items.find(item => item.id==='i3');
  await expect(trigger).toHaveCount(1);
  await expect((await readItem()).revealed).not.toHaveProperty('solution');
  await trigger.press('Enter');
  await expect(panel.getByRole('heading')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(panel.getByRole('button',{name:'Xem đáp án'})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(panel.getByRole('button',{name:'Đóng',exact:true})).toBeFocused();
  await page.screenshot({path:info.outputPath('help-menu.png')});
  if (browserName==='chromium') {
    const mobile = page.viewportSize();
    await page.setViewportSize({width:1280,height:800});
    await expect(panel.getByRole('button',{name:'Xem đáp án'})).toBeVisible();
    await page.screenshot({path:info.outputPath('help-desktop.png')});
    await page.setViewportSize(mobile);
  }
  await panel.getByRole('button',{name:'Gợi ý',exact:true}).tap();
  await panel.getByRole('button',{name:'Mở gợi ý 1',exact:true}).tap();
  await expect(panel.getByText(/^Gợi ý 1 · /)).toBeVisible();
  await panel.getByRole('button',{name:'Về trợ giúp'}).tap();
  await panel.getByRole('button',{name:'Xem đáp án',exact:true}).tap();
  await panel.getByRole('button',{name:'Huỷ',exact:true}).tap();
  expect((await readItem()).revealed).toMatchObject({solutionSeen:false,hints:[expect.any(String)]});
  expect((await readItem()).revealed).not.toHaveProperty('solution');
  await panel.getByRole('button',{name:'Xem đáp án',exact:true}).tap();
  await panel.getByRole('button',{name:'Mở đáp án',exact:true}).tap();
  await expect(panel.getByText('Đã xem lời giải',{exact:true})).toBeVisible();
  const revealed = (await readItem()).revealed;
  expect(revealed).toMatchObject({solutionSeen:true,solution:expect.any(String)});
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.reload();
  await expect(active.getByText('Đã xem lời giải',{exact:true})).toBeVisible();
  expect((await readItem()).revealed).toEqual(revealed);
});
