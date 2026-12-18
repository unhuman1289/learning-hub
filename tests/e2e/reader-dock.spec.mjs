import { test, expect } from '@playwright/test';
import { deskReady, openBook } from './room.mjs';
import { READER_CHROME_LESSON } from './fixtures/reader-dock.mjs';

const active = page => page.locator('.lesson-flow-window-page[data-active]');
const dock = page => page.getByRole('navigation', { name: 'Điều hướng bài học' });
const progress = page => page.getByRole('progressbar', { name: 'Tiến độ bài làm' });
const panel = page => page.getByRole('dialog', { name: /^Bột/ });
const summary = page => page.getByRole('region', { name: 'Tổng kết bài' });

async function open(page, id = 'les_00000000000000000001') {
  await page.goto('/');
  await page.getByRole('button', { name: 'Ếch thử', exact: true }).click();
  await openBook(page, 'Deutsch');
  await page.locator('summary').filter({ hasText: 'Bài khác trong sổ' }).click();
  await page.locator(`a[href="/?bai2=${id}"]`).click();
  await expect(dock(page)).toBeVisible();
  return '/api/lessons/' + id;
}

async function goTo(page, number) {
  await dock(page).getByRole('button', { name: 'Tổng kết', exact: true }).click();
  await summary(page).getByRole('button', { name: new RegExp(`^Câu ${number} ·`) }).click();
  await expect(active(page)).toHaveAttribute('data-question-page', String(number));
}

async function noOverflow(page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
}

async function hitTarget(control, rounded = false) {
  await expect(control).toBeVisible();
  const box = await control.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(await control.evaluate((el, rounded) => {
    const { left, top, width, height } = el.getBoundingClientRect();
    const points = rounded
      ? [[width / 2, 6], [6, height / 2], [width - 6, height / 2], [width / 2, height - 6]]
      : [[6, 6], [width - 6, 6], [6, height - 6], [width - 6, height - 6]];
    return [[width / 2, height / 2], ...points]
      .every(([x, y]) => el.contains(document.elementFromPoint(left + x, top + y)));
  }, rounded)).toBe(true);
}

test.beforeEach(async ({ page }) => {
  // Synthetic Worker and tests only. Browser requests to any other origin are blocked.
  await page.route(/https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
});

test.describe('reader tab turns', () => {
  test.use({ reducedMotion: 'no-preference' });

  test('turns in dock order and keeps the worksheet mounted', async ({ page }, testInfo) => {
    await open(page, READER_CHROME_LESSON);
    await goTo(page, 2);
    const html = page.locator('html');
    await expect(html).not.toHaveAttribute('data-lesson-turn');
    const field = active(page).getByRole('textbox', { name: 'Bài làm của bạn' });
    await field.fill('Lena kann heute Suppe kochen.');
    const y = await field.evaluate(element => {
      window.readerFixtureField = element;
      element.setSelectionRange(5, 9);
      return window.scrollY;
    });
    const tab = name => dock(page).getByRole('button', { name, exact: true });

    await page.evaluate(() => {
      window.readerFixtureTurns = [];
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = update => {
        const turn = {
          direction: document.documentElement.dataset.lessonTurn,
          dock: getComputedStyle(document.querySelector('[data-reader-controls]')).viewTransitionName,
          ready: false,
        };
        window.readerFixtureTurns.push(turn);
        const transition = start(update);
        void transition.ready.then(() => { turn.ready = true; }, () => {});
        return transition;
      };
    });
    const turn = async (name, direction, viaKeyboard = false, screenshot) => {
      if (viaKeyboard) {
        await tab(name).focus();
        await page.keyboard.press('Enter');
      } else {
        await tab(name).click();
      }
      await expect(tab(name)).toHaveAttribute('aria-current', 'page');
      await expect.poll(() => page.evaluate(() => window.readerFixtureTurns.at(-1))).toEqual({
        direction, dock: 'reader-controls', ready: true,
      });
      if (screenshot) await page.screenshot({ path: testInfo.outputPath(screenshot) });
      await expect(html).not.toHaveAttribute('data-lesson-turn');
      await expect(html).not.toHaveAttribute('data-reader-dock-turn');
    };

    await turn('Tài liệu', 'previous', true, 'native-previous.png');
    const materials = page.locator('[data-reader-materials]');
    const work = page.locator('[data-reader-paper]');
    await expect(materials.getByRole('heading', { name: 'Tài liệu', exact: true })).toBeFocused();
    await expect(work).toHaveAttribute('inert');
    await page.keyboard.press('ArrowRight');
    await expect(tab('Tài liệu')).toHaveAttribute('aria-current', 'page');

    await turn('Tổng kết', 'next', false, 'native-next.png');
    await expect(summary(page).getByRole('heading', { level: 1 })).toBeFocused();
    await expect(materials).toHaveAttribute('inert');
    expect(await page.evaluate(() => {
      const field = window.readerFixtureField;
      field.focus();
      return [field.isConnected, field.closest('[inert]').getAttribute('aria-hidden'), field === document.activeElement];
    })).toEqual([true, 'true', false]);

    await turn('Bài làm', 'previous', true);
    await expect(field).toBeFocused();
    expect(await field.evaluate(element => [element === window.readerFixtureField, element.selectionStart, element.selectionEnd])).toEqual([true, 5, 9]);
    expect(await page.evaluate(() => scrollY)).toBeCloseTo(y, 0);
    await expect(field).toHaveValue('Lena kann heute Suppe kochen.');
    await field.press('ArrowRight');
    await expect(active(page)).toHaveAttribute('data-question-page', '2');
    await turn('Tổng kết', 'next');
    await turn('Tài liệu', 'previous');
    await turn('Bài làm', 'next');
    expect(await page.evaluate(() => window.readerFixtureTurns.map(turn => turn.direction))).toEqual([
      'previous', 'next', 'previous', 'next', 'previous', 'next',
    ]);

    await page.evaluate(() => {
      window.readerFixtureStart = document.startViewTransition;
      document.startViewTransition = undefined;
    });
    await tab('Tài liệu').click();
    await expect(page.locator('.lesson-flow-leaf')).toHaveAttribute('data-fallback-turn', 'previous');
    await page.screenshot({ path: testInfo.outputPath('materials-fallback.png') });
    await expect(page.locator('.lesson-flow-leaf')).not.toHaveAttribute('data-fallback-turn');

    await page.evaluate(() => { document.startViewTransition = window.readerFixtureStart; });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await tab('Bài làm').click();
    await expect(field).toBeFocused();
    await expect(page.locator('.lesson-flow-leaf')).not.toHaveAttribute('data-fallback-turn');
    await expect(html).not.toHaveAttribute('data-lesson-turn');
    expect(await page.evaluate(() => window.readerFixtureTurns.length)).toBe(6);
    await page.screenshot({ path: testInfo.outputPath('work-reduced-motion.png') });
  });
});

test('Nhà Học chrome, Materials and floating Bột preserve the current work', async ({ page }, testInfo) => {
  const attachmentId = 'img_000000000000000000000005';
  const posts = [];
  let emptyMaterials = false;
  let withAttachment = false;
  await page.route('**/api/uploads/' + attachmentId, route => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL1wQAAAABJRU5ErkJggg==', 'base64'),
  }));
  await page.route('**/api/lessons/*?*view=reader*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (!data.lesson) return route.fulfill({ response });
    data.lesson.sections = emptyMaterials ? [] : [{
      heading: 'Modalverb · tài liệu mẫu',
      text: 'Đọc tài liệu trước khi quay lại câu đang làm.\n'.repeat(65),
    }];
    data.lesson.sources = emptyMaterials ? [] : [{
      url: 'https://example.test/lesson-source',
      title: 'Nguồn mẫu',
      readScope: 'full',
      retrievedAt: '2026-12-18T07:00:00Z',
    }];
    data.lesson.sheet = null;
    data.lesson.diagram = null;
    data.lesson.knowledge = [];
    // Pre-existing synthetic private receipt. No image upload is performed.
    if (withAttachment) data.lesson.draft.i5 ??= { answer: '', attachmentIds: [attachmentId] };
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/lessons/*/tutor', route => route.fulfill({ json: {
    turns: [], enabled: true, remaining: 20,
  } }));
  page.on('request', request => {
    if (request.method() === 'POST' && /submissions|reveal|uploads/.test(request.url())) posts.push(request.url());
  });
  const url = await open(page, READER_CHROME_LESSON);
  const mast = page.locator('.lh-mast');
  const profile = mast.getByRole('button', { name: 'Đổi người', exact: true });
  const bot = page.getByRole('button', { name: 'Bột', exact: true });
  const materials = dock(page).getByRole('button', { name: 'Tài liệu', exact: true });
  const workTab = dock(page).getByRole('button', { name: 'Bài làm', exact: true });
  const materialsPage = page.locator('[data-reader-materials]');
  await expect(mast.getByRole('link', { name: 'Nhà Học · Bàn học' })).toBeVisible();
  await expect(mast.getByText(/\d+ phút|Đổi người/)).toHaveCount(0);
  await expect(profile).toHaveCount(1);
  await hitTarget(profile, true);
  await profile.click();
  await expect(mast.getByRole('button', { name: 'Chọn người học', exact: true })).toBeVisible();
  await mast.getByRole('button', { name: 'Mục tiêu học', exact: true }).click();
  const target = page.getByRole('dialog', { name: 'Mục tiêu học', exact: true });
  await expect(target.getByRole('spinbutton')).toBeFocused();
  await target.getByRole('button', { name: '45', exact: true }).click();
  const targetSaved = page.waitForResponse(response => response.url().endsWith('/api/study') &&
    response.request().postDataJSON()?.targetMinutes === 45);
  await target.getByRole('button', { name: 'Lưu mục tiêu' }).click();
  expect((await targetSaved).ok()).toBe(true);
  await expect(profile).toBeFocused();
  await expect(dock(page).getByRole('button')).toHaveText(['Tài liệu', 'Bài làm', 'Tổng kết']);
  await expect(dock(page).getByRole('button', { name: 'Bột' })).toHaveCount(0);

  await page.screenshot({ path: testInfo.outputPath('nha-hoc-portrait.png') });
  await goTo(page, 2);
  const work = active(page).getByRole('textbox', { name: 'Bài làm của bạn' });
  await work.fill('Nháp Q2 · Lena kann heute Suppe kochen.');
  await work.evaluate(field => {
    field.focus();
    field.setSelectionRange(5, 9);
    window.scrollBy({top: 60, behavior: "instant"});
  });
  const workY = await page.evaluate(() => window.scrollY);
  await expect(progress(page).locator('xpath=ancestor::section[contains(@class,"lesson-flow-page")]')).toBeVisible();
  await expect(progress(page)).toHaveText('');
  await expect(active(page).getByText('Tài liệu bài học', { exact: true })).toHaveCount(0);
  await materials.click();
  await expect(materials).toHaveAttribute('aria-current', 'page');
  await expect(materialsPage.getByRole('heading', { name: 'Tài liệu', exact: true })).toBeFocused();
  await expect(work).toBeHidden();
  const source = materialsPage.getByRole('link', { name: 'Nguồn mẫu' });
  await expect(source).toHaveAttribute('href', 'https://example.test/lesson-source');
  await page.screenshot({ path: testInfo.outputPath('materials-portrait.png') });
  await source.focus();
  const materialsY = await page.evaluate(() => window.scrollY);
  await workTab.click();
  await expect(work).toBeFocused();
  expect(await work.evaluate(field => [field.selectionStart, field.selectionEnd])).toEqual([5, 9]);
  expect(await page.evaluate(() => window.scrollY)).toBeCloseTo(workY, 0);
  await expect(work).toHaveValue('Nháp Q2 · Lena kann heute Suppe kochen.');
  await materials.click();
  await expect(source).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBeCloseTo(materialsY, 0);
  await workTab.click();
  await page.screenshot({ path: testInfo.outputPath('paper-portrait.png') });
  expect(posts).toEqual([]);
  const scrollBeforeBột = await page.evaluate(() => window.scrollY);
  await bot.click();
  await expect(panel(page).getByRole('heading', { name: 'Bột · Câu 2' })).toBeFocused();
  await panel(page).getByRole('button', { name: 'Gợi ý', exact: true }).click();
  await expect(panel(page).getByText(/Sau Modalverb/)).toBeVisible();
  await expect(panel(page).locator('.reader-help-header [data-pet-state]')).toHaveAttribute('data-pet-state', 'nod');
  await page.keyboard.press('Escape');
  await expect(bot).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBeCloseTo(scrollBeforeBột, 0);
  await expect.poll(async () => (await page.request.get(url + '?view=reader').then(r => r.json())).lesson.draft.i2?.answer)
    .toBe('Nháp Q2 · Lena kann heute Suppe kochen.');
  const returnToBook = active(page).getByRole('link', {name:'Về sổ', exact:true});
  await expect(returnToBook).toHaveAttribute('href', '/?sach=sub_dddddddddddddddddddd');
  await expect(returnToBook.locator('xpath=ancestor::header[contains(@class,"reader-paper-header")]')).toBeVisible();
  await expect(page.locator('.lh-reader-shell .lh-book-bar')).toHaveCount(0);
  const portrait = page.viewportSize();
  for (const [label, viewport] of [['mobile', portrait], ['desktop', {width:1280, height:800}]]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => window.scrollTo({top:0, behavior:'instant'}));
    await expect(returnToBook).toBeVisible();
    await page.screenshot({path:testInfo.outputPath(label + '-ve-so.png')});
  }
  await page.setViewportSize(portrait);
  await returnToBook.click();
  const lesson = page.locator(`a[href="/?bai2=${READER_CHROME_LESSON}"]`);
  if (!(await lesson.isVisible())) await page.locator('summary').filter({hasText:'Bài khác trong sổ'}).click();
  await expect(lesson).toBeVisible();
  await lesson.click();
  await expect(active(page)).toHaveAttribute('data-question-page', '2');
  await expect(work).toHaveValue('Nháp Q2 · Lena kann heute Suppe kochen.');
  withAttachment = true;
  await page.reload();
  await goTo(page, 5);
  const receipt = active(page).getByRole('link', { name: 'Xem ảnh 1' });
  await expect(receipt).toHaveAttribute('href', '/api/uploads/' + attachmentId);
  await materials.click();
  await workTab.click();
  await expect(receipt).toBeVisible();
  await expect(active(page).getByText('Đã lưu ảnh', { exact: true })).toBeVisible();
  await expect(active(page).getByRole('button', { name: 'Gỡ ảnh 1' })).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: testInfo.outputPath('paper-desktop.png') });
  emptyMaterials = true;
  await page.reload();
  await materials.click();
  await expect(materialsPage.getByText('Bài này chưa có tài liệu kèm theo.')).toBeVisible();
  await expect(materialsPage.getByRole('link', { name: 'Nguồn mẫu' })).toHaveCount(0);
  expect(posts.map(post => new URL(post).pathname)).toEqual([url + '/items/i2/reveal']);
});

test('from Sổ to Q2, Bột, Q3, photo-only draft and uncertain submission', async ({ page }) => {
  const reveals = [];
  let held = false;
  let releaseReveal;
  const lateReveal = new Promise(resolve => { releaseReveal = resolve; });
  let failReveal = false;
  let enabled = true;
  let remaining = 20;
  const chat = [];
  await page.route('**/api/lessons/*/tutor', route => route.fulfill({ json: {
    turns: chat,
    enabled, remaining, displayName: 'Ếch', self: 'em', call: 'chị Ếch',
  } }));
  await page.route('**/api/tutor', async route => {
    const data = route.request().postDataJSON();
    expect(route.request().headers()['x-lh-profile']).toBe('demo-ech');
    chat.push({ id: 'synthetic-turn-2', item_id: data.itemId, question: data.question, answer: 'Tìm động từ cuối câu.', status: 'answered' });
    await route.fulfill({ contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"Tìm động từ cuối câu."}\n\nevent: done\ndata: {"id":"synthetic-turn-2"}\n\n' });
  });
  await page.route('**/items/*/reveal', async route => {
    reveals.push([new URL(route.request().url()).pathname.split('/').at(-2), route.request().postDataJSON().level]);
    if (failReveal) return route.fulfill({ status: 409, json: { error: 'Synthetic rejection' } });
    if (held) await lateReveal;
    await route.continue();
  });
  const url = await open(page);
  const read = () => page.evaluate(async url => (await fetch(url + '?view=reader')).json(), url);
  const old = await read();
  const total = old.lesson.items.length;
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '0');
  await goTo(page, 2);
  const work = active(page).getByRole('textbox', { name: 'Bài làm của bạn' });
  await page.route('**/draft', route => route.fulfill({ status: 503, json: { error: 'Lưu nháp chưa khả dụng.' } }));
  await work.fill('Nháp khi mất kết nối');
  await expect(page.getByText('Lưu nháp chưa khả dụng.', { exact: true })).toBeVisible();
  await expect(work).toHaveValue('Nháp khi mất kết nối');
  await page.unroute('**/draft');
  await work.fill('Lena kann heute Suppe kochen.');
  await work.evaluate(el => el.setSelectionRange(5, 9));
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '1');
  const bot = page.getByRole('button', { name: 'Bột', exact: true });
  await bot.click();
  await expect(panel(page).getByRole('heading', { name: 'Bột · Câu 2' })).toBeFocused();
  expect(await panel(page).evaluate(el => el.matches(':modal'))).toBe(true);
  await expect(panel(page).getByRole('textbox')).toBeVisible();
  expect(reveals).toEqual([]);
  const stale = await page.request.post(url + '/items/i2/reveal', {
    headers: { Origin: new URL(page.url()).origin, 'X-LH-Profile': 'demo-adult' }, data: { level: 'solution' },
  });
  expect(stale.status()).toBe(403);
  await stale.json();
  expect((await read()).lesson.items[1].revealed.solutionSeen).toBe(false);
  await page.keyboard.press('Escape');
  await expect(bot).toBeFocused();
  expect(await work.evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([5, 9]);

  await bot.click();
  await panel(page).getByRole('textbox').fill('Bắt đầu từ đâu?');
  await panel(page).getByRole('button', { name: 'Gửi', exact: true }).click();
  await expect(panel(page).getByText('Tìm động từ cuối câu.', { exact: true })).toBeVisible();
  expect(chat[0].item_id).toBe('i2');
  const hint = panel(page).getByRole('button', { name: 'Gợi ý', exact: true });
  const answer = panel(page).getByRole('button', { name: 'Đáp án', exact: true });
  await hitTarget(hint);
  await hitTarget(answer);
  await page.screenshot({ path: test.info().outputPath('portrait-bot.png') });
  await hint.click();
  await expect(panel(page).getByText(/Sau Modalverb/)).toBeVisible();
  failReveal = true;
  await answer.click();
  await expect(panel(page).getByText(/Chưa nhận được đáp án/)).toBeVisible();
  expect((await read()).lesson.items[1].revealed.solutionSeen).toBe(false);
  failReveal = false;
  await answer.click();
  const seen = panel(page).getByRole('button', { name: 'Đã xem đáp án', exact: true });
  await expect(seen).toBeEnabled();
  await expect(panel(page).locator('.reader-help-result')).toContainText('Lena kann heute Suppe kochen.');
  await seen.click();
  expect(reveals).toEqual([['i2', 'hint1'], ['i2', 'solution'], ['i2', 'solution']]);
  await page.keyboard.press('Escape');
  await expect(work).toHaveValue('Lena kann heute Suppe kochen.');
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '1');
  await dock(page).getByRole('button', { name: 'Tổng kết', exact: true }).click();
  await expect(summary(page)).toContainText(`Đã trả lời 1/${total} câu`);
  await page.screenshot({ path: test.info().outputPath('portrait-summary.png') });
  await expect(summary(page).getByRole('list', { name: 'Từng câu' }).getByRole('button').first()).not.toContainText('Câu 2');
  await dock(page).getByRole('button', { name: 'Bài làm' }).click();
  await expect(active(page)).toHaveAttribute('data-question-page', '2');
  await expect(work).toHaveValue('Lena kann heute Suppe kochen.');
  await dock(page).getByRole('button', { name: 'Tổng kết', exact: true }).click();
  await expect(summary(page)).toBeVisible();
  await page.reload();
  await expect(summary(page)).toBeVisible();
  await dock(page).getByRole('button', { name: 'Bài làm' }).click();
  await expect(active(page)).toHaveAttribute('data-question-page', '2');
  await expect(work).toHaveValue('Lena kann heute Suppe kochen.');
  await active(page).getByRole('button', { name: 'Câu tiếp' }).click();
  await expect(active(page)).toHaveAttribute('data-question-page', '3');

  await page.setViewportSize({ width: 740, height: 360 });
  remaining = 0;
  await bot.click();
  await expect(panel(page).getByText(/đã đủ/)).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Gợi ý', exact: true })).toBeEnabled();
  expect(await panel(page).evaluate(el => el.matches(':modal'))).toBe(false);
  await page.screenshot({ path: test.info().outputPath('wide-bot.png') });
  await expect(panel(page).getByText('Tìm động từ cuối câu.', { exact: true })).toHaveCount(0);
  held = true;
  await panel(page).getByRole('button', { name: 'Đáp án', exact: true }).click();
  await expect.poll(() => reveals.at(-1)).toEqual(['i3', 'solution']);
  await panel(page).getByRole('button', { name: 'Đóng Bột' }).click();
  await goTo(page, 5);
  releaseReveal();
  held = false;
  await expect.poll(async () => (await read()).lesson.items[2].revealed.solutionSeen).toBe(true);
  enabled = false;
  await bot.click();
  await expect(panel(page).getByText('Hỏi Bột hiện chưa khả dụng cho hồ sơ này.')).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Đáp án', exact: true })).toBeEnabled();
  await panel(page).getByRole('button', { name: 'Đóng Bột' }).click();
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '1');

  await page.setViewportSize({ width: 390, height: 844 });
  const writing = active(page).getByRole('textbox', { name: 'Bài làm của bạn' });
  const file = active(page).getByLabel('Đính kèm ảnh bài làm');
  // Draw on the browser canvas so both engines exercise the real private upload route.
  const bytes = Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 40;
    const context = canvas.getContext('2d');
    context.fillStyle = '#9b4268'; context.fillRect(0, 0, 40, 40);
    return [...new Uint8Array(await (await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))).arrayBuffer())];
  }));
  let denyUpload = true;
  await page.route('**/api/uploads', route => denyUpload
    ? route.fulfill({ status: 401, json: { error: 'Phiên tải ảnh hết hạn.' } }) : route.continue());
  await writing.fill('Entwurf');
  await file.setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: bytes });
  await expect(active(page).getByText(/Phiên tải ảnh hết hạn/)).toBeVisible();
  await expect(writing).toHaveValue('Entwurf');
  await writing.fill('');
  denyUpload = false;
  await file.setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: bytes });
  await expect(active(page).getByText('Đã lưu ảnh', { exact: true })).toBeVisible();
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
  const imageURL = await active(page).getByRole('link', { name: 'Xem ảnh 1' }).getAttribute('href');
  expect((await page.request.get(imageURL)).status()).toBe(200);
  expect((await page.request.get(imageURL, { headers: { Cookie: '' } })).status()).not.toBe(200);
  await page.reload();
  await expect(dock(page)).toBeVisible();
  await goTo(page, 5);
  await expect(active(page).getByRole('button', { name: 'Gỡ ảnh 1' })).toBeVisible();
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');

  const submissionPosts = [];
  const checked = [];
  await page.route('**/submissions*', async route => {
    const request = route.request();
    if (request.method() === 'GET') {
      checked.push(new URL(request.url()).searchParams.get('clientSubmissionId'));
      return route.continue();
    }
    submissionPosts.push(request.postDataJSON().clientSubmissionId);
    const server = await route.fetch();
    expect(server.ok()).toBeTruthy();
    await route.abort();
  });
  await dock(page).getByRole('button', { name: 'Tổng kết', exact: true }).click();
  await summary(page).getByRole('button', { name: /^Nộp bài/ }).click();
  const verify = summary(page).getByRole('button', { name: 'Kiểm tra lượt nộp' });
  await expect(verify).toBeVisible();
  await verify.click();
  await expect(verify).toHaveCount(0);
  expect(submissionPosts).toHaveLength(1);
  expect(checked).toEqual([submissionPosts[0], submissionPosts[0]]);
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
  const saved = await read();
  expect(saved.lesson.draft.i5).toEqual({ answer: '', attachmentIds: [imageURL.split('/').at(-1)] });
  expect(saved.lesson.completedAt).toBeNull();
});

test('narrow, enlarged, short keyboard viewport, and safe corners', async ({ page }, testInfo) => {
  await page.route('**/api/lessons/*/tutor', route => route.fulfill({ json: {
    turns: [], enabled: true, remaining: 20,
  } }));
  // Synthetic layout fields injected into the response consumed by the real reader.
  await page.route('**/api/lessons/*?*view=reader*', async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (!data.lesson) return route.fulfill({ response });
    const [q1, q2, q3] = data.lesson.items;
    const long = 'Donaudampfschifffahrtsgesellschaftskapitänsmützenverordnung'.repeat(4);
    q1.prompt = long;
    q2.input = 'table';
    q2.headers = Array.from({ length: 10 }, (_, index) => long + index);
    q2.rowLabels = ['Zeile'];
    q3.input = 'code';
    q3.language = 'python';
    q3.starter = '# ' + long;
    await route.fulfill({ response, json: data });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Ếch thử', exact: true }).click();
  await deskReady(page);
  await page.goto('/?bai2=les_00000000000000000001');
  await expect(dock(page)).toBeVisible();
  await goTo(page, 1);
  await page.setViewportSize({ width: 320, height: 568 });
  await noOverflow(page);
  await expect(active(page).getByRole('radio').first()).toBeVisible();
  const enlargedText = await page.addStyleTag({ content: 'html { font-size: 200% !important }' });
  await noOverflow(page);
  await goTo(page, 2);
  const table = active(page).getByRole('table');
  await table.evaluate(el => { el.parentElement.scrollLeft = 200; });
  expect(await table.evaluate(el => el.parentElement.scrollLeft)).toBeGreaterThan(0);
  await expect(active(page)).toHaveAttribute('data-question-page', '2');
  await noOverflow(page);
  await goTo(page, 3);
  const code = active(page).locator('textarea').first();
  await code.evaluate(el => { el.scrollLeft = 200; });
  expect(await code.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  await code.press('ArrowRight');
  await expect(active(page)).toHaveAttribute('data-question-page', '3');
  await noOverflow(page);
  const corner = active(page).locator('[data-turn-edge="right"]');
  await corner.click();
  await expect(active(page)).toHaveAttribute('data-question-page', '4');
  await page.setViewportSize({ width: 568, height: 320 });
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 195 });
  });
  await page.getByRole('button', { name: 'Bột', exact: true }).click();
  const close = panel(page).getByRole('button', { name: 'Đóng Bột' });
  await hitTarget(close);
  const composer = panel(page).getByRole('textbox');
  await composer.fill('Hỏi khi bàn phím đang mở');
  await expect(composer).toBeFocused();
  await panel(page).getByRole('button', { name: 'Gửi', exact: true }).scrollIntoViewIfNeeded();
  await hitTarget(panel(page).getByRole('button', { name: 'Gửi', exact: true }));
  await hitTarget(close);
  await noOverflow(page);
  await page.screenshot({ path: testInfo.outputPath('short-viewport.png') });
  await close.click();
  await expect(active(page)).toHaveAttribute('data-question-page', '4');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport, 'height');
  });
  await enlargedText.evaluate(style => style.remove());
  await page.getByRole('button', { name: 'Bột', exact: true }).click();
  await expect(panel(page)).toBeVisible();
  await noOverflow(page);
  await expect.poll(async () => {
    const [chat, controls] = await Promise.all([panel(page).boundingBox(), dock(page).boundingBox()]);
    return chat.y + chat.height <= controls.y;
  }).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('desktop-bot.png') });
});

test('one-tap solution and replay expose the answer line at 195 px with 200% text', async ({ page }, testInfo) => {
  const id = 'les_00000000000000000002';
  const api = '/api/lessons/' + id;
  await page.route(api + '/tutor', route => route.fulfill({ json: { turns: [], enabled: true, remaining: 20 } }));
  let posts = 0;
  await page.route(api + '/items/i2/reveal', route => {
    expect(route.request().postDataJSON()).toEqual({ level: 'solution' });
    if (++posts === 1) return route.fulfill({ status: 409, json: { error: 'Synthetic rejection before support write' } });
    return route.continue();
  });
  const readQuestion = async () => {
    const response = await page.request.get(api + '?view=reader');
    return (await response.json()).lesson.items.find(item => item.id === 'i2');
  };

  await page.goto('/');
  await page.getByRole('button', { name: 'Ếch thử', exact: true }).tap();
  await deskReady(page);
  await page.goto('/?bai2=' + id);
  await goTo(page, 2);
  await page.setViewportSize({ width: 568, height: 320 });
  const trigger = page.getByRole('button', { name: 'Bột', exact: true });
  await trigger.tap();
  const chat = panel(page);
  const close = chat.getByRole('button', { name: 'Đóng Bột' });
  await chat.getByRole('textbox').fill('Đang soạn câu hỏi');
  await page.addStyleTag({ content: 'html { font-size: 200% !important }' });
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 195 });
    visualViewport.dispatchEvent(new Event('resize'));
  });
  const showActions = async () => {
    expect(await chat.evaluate(element => {
      element.scrollTop = element.scrollHeight;
      return element.scrollTop;
    })).toBeGreaterThan(0);
    await hitTarget(close);
  };
  const receipt = chat.locator('.reader-help-result');
  const answer = chat.getByRole('button', { name: 'Đáp án', exact: true });
  await showActions();
  await answer.tap();
  await expect(receipt).toContainText('Chưa nhận được đáp án.');
  await expect(chat.getByRole('button', { name: 'Đã xem đáp án' })).toHaveCount(0);
  expect((await readQuestion()).revealed).toMatchObject({ solutionSeen: false });
  expect((await readQuestion()).revealed).not.toHaveProperty('solution');

  const expectAnswerLine = async () => {
    await expect(receipt).toContainText('Wo');
    await expect.poll(() => receipt.evaluate(element => {
      const log = element.closest('.tutor-messages');
      const sheet = element.closest('dialog');
      const header = sheet.querySelector('.reader-help-header').getBoundingClientRect();
      const bounds = log.getBoundingClientRect(), panel = sheet.getBoundingClientRect();
      const text = [...element.querySelector('p').childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim() === 'Wo');
      if (!text) return false;
      const range = document.createRange();
      range.selectNodeContents(text);
      const visibleTop = visualViewport.offsetTop;
      const visibleBottom = visibleTop + visualViewport.height;
      return [...range.getClientRects()].some(line => {
        const top = Math.max(line.top, bounds.top, header.bottom, panel.top, visibleTop);
        const bottom = Math.min(line.bottom, bounds.bottom, panel.bottom, visibleBottom);
        return bottom - top >= line.height - 1 &&
          element.contains(document.elementFromPoint((line.left + line.right) / 2, (top + bottom) / 2));
      });
    })).toBe(true);
    await hitTarget(close);
  };
  await showActions();
  const scrollY = await page.evaluate(() => window.scrollY);
  await answer.tap();
  const replay = chat.getByRole('button', { name: 'Đã xem đáp án', exact: true });
  await expect(replay).toBeEnabled();
  await expectAnswerLine();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
  expect((await readQuestion()).revealed).toMatchObject({ solutionSeen: true, solution: 'Wo' });
  await page.screenshot({ path: testInfo.outputPath('solution-visible.png') });

  await showActions();
  await replay.tap();
  await expectAnswerLine();
  expect(posts).toBe(2);
  await expect(chat.getByRole('textbox')).toHaveValue('Đang soạn câu hỏi');
  await close.tap();
  await expect(trigger).toBeFocused();
  await expect(active(page)).toHaveAttribute('data-question-page', '2');
});
