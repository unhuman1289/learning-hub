import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { expect, test } from '@playwright/test';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';

const origin = 'https://learn-p1.test';
const lessonId = 'les_00000000000000000001';
const lessonUrl = '/api/lessons/' + lessonId;
let script, css, portrait;

test.beforeAll(async () => {
  const result = await build({
    entryPoints: ['tests/e2e/fixtures/learn-p1.tsx'], bundle: true, write: false,
    jsx: 'automatic', loader: { '.css': 'empty' }, platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' },
  });
  script = result.outputFiles[0].text;
  const globals = await readFile('app/globals.css', 'utf8');
  const compiled = await postcss([tailwind({ optimize: false })]).process(globals, { from: 'app/globals.css' });
  css = [compiled.css, await readFile('app/hub/study-room.css', 'utf8'),
    await readFile('app/hub/speaking-practice.css', 'utf8')].join('\n');
  portrait = await readFile('public/speaking/months/m12.webp');
});

async function mount(context, handle = route => route.abort()) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    if (url.pathname === '/app.css') return route.fulfill({ contentType: 'text/css', body: css });
    if (url.pathname === '/speaking/months/m12.webp') return route.fulfill({ contentType: 'image/webp', body: portrait });
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>` });
    return url.pathname.startsWith('/api/') ? handle(route, url) : route.abort();
  });
}

async function targets(locator) {
  return locator.evaluateAll(elements => elements.map(el => {
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    // Check inside the painted corners, including the pill-shaped reconnect button.
    const inset = el.closest('.speaking-overlay') ? 12 : 6;
    const points = [[(left + right) / 2, (top + bottom) / 2],
      [left + inset, top + inset], [right - inset, top + inset],
      [left + inset, bottom - inset], [right - inset, bottom - inset]];
    return {
      name: el.getAttribute('aria-label') || el.textContent.trim(), width, height,
      hits: points.map(([x, y]) => el.contains(document.elementFromPoint(x, y))),
    };
  }));
}

test('the mute perimeter toggles only the mic at 320×568', async ({ context, page }, info) => {
  await mount(context);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(origin);
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Phụ đề' }).tap();
  await dialog.getByRole('button', { name: 'Gợi ý', exact: true }).tap();
  const mic = dialog.getByRole('button', { name: /^(Tắt|Bật) mic$/ });
  const { x, y, width, height } = await mic.boundingBox();
  let muted = false;
  for (const [dx, dy] of [[6, 6], [width - 6, 6], [6, height - 6], [width - 6, height - 6]]) {
    await page.touchscreen.tap(x + dx, y + dy);
    muted = !muted;
    await expect(mic).toHaveAttribute('aria-pressed', String(muted));
    await expect(dialog.getByRole('list', { name: 'Phụ đề đang chạy' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Đóng gợi ý' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Kết thúc', exact: true })).toBeVisible();
  }
  await page.screenshot({path: info.outputPath('mute-perimeter-320.png')});
});

test('caption and hint targets stay separate from End under text scaling and safe-area insets', async ({ context, page, browserName }, info) => {
  await mount(context);
  for (const [width, height] of [[320, 568], [568, 320], [390, 844], [844, 390], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await page.goto(origin);
    const dialog = page.getByRole('dialog');
    const end = dialog.getByRole('button', { name: 'Kết thúc', exact: true });
    const hints = dialog.getByRole('button', { name: 'Gợi ý', exact: true });
    const captions = dialog.getByRole('button', { name: 'Phụ đề', exact: true });
    const close = dialog.getByRole('button', { name: 'Đóng gợi ý' });
    for (const factor of [100, 150, 200]) {
      await page.evaluate(percent => { document.documentElement.style.fontSize = percent + '%'; }, factor);
      for (const safeArea of [false, true]) {
        await dialog.evaluate((el, useInsets) => {
          for (const [side, px] of [['top', 20], ['left', 18], ['right', 18], ['bottom', 24]]) {
            el.style.setProperty('--call-safe-' + side, useInsets ? px + 'px' : '0px');
          }
        }, safeArea);
        const initialEnd = await end.boundingBox();
        await captions.tap();
        await hints.tap();
        const currentEnd = await end.boundingBox();
        for (const dimension of ['x', 'y', 'height', 'width']) {
          expect(Math.abs(currentEnd[dimension] - initialEnd[dimension]),
            `${width}×${height} ${factor}% insets=${safeArea} End ${dimension}`).toBeLessThan(0.5);
        }
        await expect(close, `${width}×${height} ${factor}% with insets=${safeArea}`).toBeInViewport({ ratio: 0.98 });
        const controls = dialog.locator('.speaking-controls button, .speaking-dismiss');
        for (const result of await targets(controls)) {
          const scenario = `${width}×${height} ${factor}% insets=${safeArea} ${result.name}`;
          expect(result.width, scenario).toBeGreaterThanOrEqual(44);
          expect(result.height, scenario).toBeGreaterThanOrEqual(44);
          expect(result.hits, scenario).toEqual([true, true, true, true, true]);
        }
        if (factor === 200 && safeArea && width <= 568) {
          await expect(dialog.getByRole('status'),`${width}×${height} status`).toBeInViewport({ratio:0.98});
          for (const body of [dialog.getByRole('list',{name:'Phụ đề đang chạy'}),
            dialog.getByRole('group',{name:'Nội dung gợi ý'})]) {
            const box=await body.boundingBox();
            expect(box.height).toBeGreaterThanOrEqual(24);
            await expect(body).toBeInViewport({ratio:0.98});
          }
          await page.screenshot({ path: info.outputPath(`${width}-large-both.png`) });
        }
        await close.tap();
        await expect(dialog.getByRole('list', { name: 'Phụ đề đang chạy' })).toBeVisible();
        await expect(hints).toBeFocused();
        if (factor === 200 && safeArea && width <= 568) {
          await page.keyboard.press('Enter');
          await expect(dialog.getByRole('heading', { name: 'Gợi ý cho lượt nói' })).toBeFocused();
          await close.focus();
          await expect(close).toBeInViewport({ ratio: 0.98 });
          await page.keyboard.press('Enter');
          await expect(hints).toBeFocused();
        }
        await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
        await expect(end).toBeFocused();
        await captions.tap();
      }
    }
    await page.locator('#network').dispatchEvent('change');
    const reconnect = dialog.getByRole('button', { name: 'Nối lại' });
    await expect(reconnect).toBeVisible();
    for (const result of await targets(dialog.locator('.speaking-hangup, .speaking-overlay button'))) {
      expect(result.hits, `${width}×${height} network ${result.name}`).toEqual([true, true, true, true, true]);
    }
    await reconnect.tap();
    await end.tap();
    await expect(page.getByText('Đã kết thúc')).toBeVisible();
  }
});

const openLesson = { id: lessonId, subjectId: 'demo-book', completedAt: null, updated: 'r0',
  items: [], stages: [], draft: { i1: { answer: 'Bản đầu' } }, draftRevision: 0 };

function serveLesson(route, url, lesson) {
  if (url.searchParams.get('view') !== 'reader') return route.fulfill({ json: { lesson } });
  expect(route.request().headers()['x-lh-profile']).toBe('demo');
  return route.fulfill({ headers: { 'X-LH-Profile': 'demo' }, json: { lesson, submissions: [], study: {} } });
}

test('two lesson tabs reconcile both directions and recover a lost write acknowledgement', async ({ context, page }) => {
  let lesson = { ...openLesson };
  let writes = 0;
  await mount(context, (route, url) => {
    if (url.pathname === lessonUrl) return serveLesson(route, url, lesson);
    if (url.pathname === lessonUrl + '/feedback') return route.fulfill({ json: { lesson, submissions: [] } });
    if (url.pathname === lessonUrl + '/completion') {
      const { completed, expectedUpdated } = route.request().postDataJSON();
      expect(expectedUpdated).toBe(lesson.updated);
      lesson = { ...lesson, completedAt: completed ? '2026-12-12T10:00:00Z' : null, updated: 'r' + ++writes };
      return completed ? route.abort() : route.fulfill({ json: lesson });
    }
    return route.abort();
  });
  await page.goto(origin + '/?view=lesson');
  const second = await context.newPage();
  await second.goto(origin + '/?view=lesson');
  await expect(second.getByRole('button', { name: 'Xong bài' })).toBeEnabled();
  await page.getByRole('button', { name: 'Xong bài' }).click();
  await expect(page.locator('#notice')).toHaveText('Đã đánh dấu xong bài.');
  await second.bringToFront();
  await expect(second.getByRole('button', { name: 'Mở lại bài' })).toBeEnabled();
  await second.getByRole('button', { name: 'Mở lại bài' }).click();
  await expect(second.locator('#notice')).toHaveText('Đã mở lại bài.');
  await page.bringToFront();
  await expect(page.locator('#notice')).toHaveText('Bài đã được mở lại ở nơi khác.');
  expect(writes).toBe(2);
});

test('server completion or reopen during preflight preserves a different unsaved draft', async ({ context, page }) => {
  let lesson = { ...openLesson };
  let completionWrites = 0;
  await mount(context, (route, url) => {
    if (url.pathname === lessonUrl) return serveLesson(route, url, lesson);
    if (url.pathname === lessonUrl + '/draft') return route.abort();
    if (url.pathname === lessonUrl + '/feedback') return route.fulfill({ json: { lesson, submissions: [] } });
    if (url.pathname === lessonUrl + '/completion') completionWrites++;
    return route.abort();
  });
  await page.goto(origin + '/?view=lesson');
  const draft = page.getByRole('textbox', { name: 'Nháp' });
  await expect(draft).toHaveValue('Bản đầu');
  await draft.fill('Nháp cục bộ');
  lesson = { ...lesson, completedAt: '2026-12-12T10:00:00Z', updated: 'r2', draftRevision: 2, draft: { i1: { answer: 'Nháp từ xa' } } };
  await page.getByRole('button', { name: 'Xong bài' }).click();
  await expect(page.locator('#notice')).toHaveText('Bài đã được đánh dấu xong ở nơi khác.');
  await expect(draft).toHaveValue('Nháp cục bộ');
  lesson = { ...lesson, completedAt: null, updated: 'r3' };
  await page.getByRole('button', { name: 'Mở lại bài' }).click();
  await expect(page.locator('#notice')).toHaveText('Bài đã được mở lại ở nơi khác.');
  await expect(page.locator('#remote')).toHaveText('Nháp từ xa');
  await expect(draft).toHaveValue('Nháp cục bộ');
  expect(completionWrites).toBe(0);
});

for (const savesFirst of [true, false]) {
  test(`completion during autosave preserves later local work when ${savesFirst ? 'the write wins' : 'completion wins'}`, async ({ context, page }) => {
    let lesson = { ...openLesson };
    let writes = 0;
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    await mount(context, async (route, url) => {
      if (url.pathname === lessonUrl) return serveLesson(route, url, lesson);
      if (url.pathname === lessonUrl + '/feedback') return route.fulfill({ json: { lesson, submissions: [] } });
      if (url.pathname === lessonUrl + '/completion') {
        const { completed, expectedUpdated } = route.request().postDataJSON();
        expect(expectedUpdated).toBe(lesson.updated);
        lesson = { ...lesson, completedAt: completed ? '2026-12-12T10:00:00Z' : null, updated: completed ? 'done' : 'reopened' };
        return route.fulfill({ json: lesson });
      }
      if (url.pathname === lessonUrl + '/draft') {
        const { revision, answers } = route.request().postDataJSON();
        const first = ++writes === 1;
        if (first && !savesFirst) {
          started.resolve();
          await release.promise;
        }
        if (lesson.completedAt) return route.fulfill({ status: 409, json: {
          code: 'lesson_completed', error: 'Bài đã hoàn thành. Mở lại bài để tiếp tục lưu nháp.',
        } });
        expect(revision).toBe(lesson.draftRevision);
        lesson = { ...lesson, draftRevision: revision + 1, draft: answers, updated: 'save' + revision };
        if (first) {
          started.resolve();
          await release.promise;
        }
        return route.fulfill({ json: { revision: revision + 1 } });
      }
      return route.abort();
    });
    await page.goto(origin + '/?view=lesson');
    const second = await context.newPage();
    await second.goto(origin + '/?view=lesson');
    const draft = second.getByRole('textbox', { name: 'Nháp' });
    await expect(draft).toHaveValue('Bản đầu');
    await draft.fill('Nháp đang gửi');
    await started.promise;
    await draft.fill('Viết tiếp trên máy');
    const finish = page.getByRole('button', { name: 'Xong bài' });
    await finish.click();
    if (savesFirst) {
      await expect(page.locator('#notice')).toHaveText('Bản đã lưu vừa thay đổi. Hãy xem lại trước khi đánh dấu xong.');
      await finish.click();
    }
    await expect(page.locator('#completion')).toHaveText('Xong');
    await second.bringToFront();
    await second.evaluate(id => window.dispatchEvent(new CustomEvent('lh:lesson-completion', { detail: { id, learnerId: 'demo' } })), lessonId);
    await expect(second.locator('#completion')).toHaveText('Mở');
    release.resolve();
    await expect(second.locator('#notice')).toHaveText('Bài đã được đánh dấu xong ở nơi khác.');
    await expect(second.locator('#completion')).toHaveText('Xong');
    await expect(draft).toHaveValue('Viết tiếp trên máy');
    expect(lesson.draft.i1.answer).toBe(savesFirst ? 'Nháp đang gửi' : 'Bản đầu');
    expect(lesson.draftRevision).toBe(savesFirst ? 1 : 0);
    expect(writes).toBe(1);

    if (savesFirst) {
      await second.reload();
      await expect(draft).toHaveValue('Viết tiếp trên máy');
    }
    await second.getByRole('button', { name: 'Mở lại bài' }).click();
    await expect(second.locator('#notice')).toHaveText('Đã mở lại bài.');
    await expect.poll(() => lesson.draft.i1.answer).toBe('Viết tiếp trên máy');
    expect(writes).toBe(2);
  });
}

test('old profile cannot write completion after an asynchronous preflight', async ({ context, page }) => {
  let release, reading;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reading = resolve; });
  let writes = 0;
  await mount(context, async (route, url) => {
    if (url.pathname === lessonUrl) {
      if (!url.searchParams.has('view')) { reading(); await blocked; }
      return serveLesson(route, url, openLesson);
    }
    if (url.pathname === lessonUrl + '/completion') writes++;
    return route.abort();
  });
  await page.goto(origin + '/?view=lesson');
  await page.getByRole('button', { name: 'Xong bài' }).click();
  await started;
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('lh:profile-change', { detail: 'another-profile' })));
  release();
  await expect(page.locator('#completion')).toBeEmpty();
  expect(writes).toBe(0);
});

test('study clock retries the exact hidden-page batch and reports new time separately', async ({ context, page }) => {
  const reports = [];
  const stored = new Map();
  await mount(context, route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      reports.push(body);
      stored.set(body.batchId, body.seconds);
      if (reports.length === 1) return route.abort();
    }
    return route.fulfill({ json: { day: '2026-12-12', targetMinutes: 45, seconds: { AI: [...stored.values()].reduce((a, b) => a + b, 0) } } });
  });
  await page.clock.install();
  await page.goto(origin + '/?view=study');
  await expect(page.getByRole('button', { name: 'Rời sổ' })).toBeVisible();
  await page.clock.runFor(10_000);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await expect.poll(() => reports.length).toBe(1);
  await page.clock.runFor(7_000); // hidden interval is not part of either batch
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
  await page.clock.runFor(10_000);
  await page.getByRole('button', { name: 'Rời sổ' }).click();
  await expect.poll(() => reports.length).toBe(3);
  expect(reports[1]).toEqual(reports[0]);
  expect(reports[2].batchId).not.toBe(reports[0].batchId);
  expect(reports[2].seconds).toBeGreaterThanOrEqual(10);
  expect(reports[2].seconds).toBeLessThan(12);
  expect(reports[2].learnerId).toBe('demo');
});

test('profile form sends only the edited text-support key', async ({ context, page }) => {
  let patch;
  let reads = 0;
  const profile = { displayName: 'Demo', explainLanguage: 'vi', personalPrompt: '', preferences: { listeningVoice: 'f' } };
  await mount(context, route => {
    if (route.request().method() === 'GET') {
      reads++;
      return route.fulfill({ json: { settings: profile } });
    }
    patch = route.request().postDataJSON();
    return route.fulfill({ json: { settings: { ...profile, preferences: { listeningVoice: 'm', replaceAudioWithText: true } } } });
  });
  await page.goto(origin + '/?view=settings');
  await page.getByRole('checkbox', { name: 'Thay âm thanh bằng chữ' }).check();
  await page.getByRole('button', { name: 'Lưu' }).click();
  await expect(page.getByRole('status')).toHaveText('Đã lưu.');
  expect(patch).toEqual({ preferences: { replaceAudioWithText: true }, expected: { replaceAudioWithText: false } });
  expect(reads).toBe(1);
});

test('after a lost write and failed read, the next click only verifies completion', async ({ context, page }) => {
  let lesson = { ...openLesson };
  let writes = 0;
  let failRead = false;
  await mount(context, (route, url) => {
    if (url.pathname === lessonUrl) {
      if (failRead) {
        failRead = false;
        return route.abort();
      }
      return serveLesson(route, url, lesson);
    }
    if (url.pathname === lessonUrl + '/feedback') return route.fulfill({ json: { lesson, submissions: [] } });
    if (url.pathname === lessonUrl + '/completion') {
      writes++;
      failRead = true;
      lesson = { ...lesson, completedAt: '2026-12-12T10:00:00Z', updated: 'r1' };
    }
    return route.abort();
  });
  await page.goto(origin + '/?view=lesson');
  const finish = page.getByRole('button', { name: 'Xong bài' });
  await finish.click();
  await expect(page.locator('#error')).toHaveText('Chưa xác nhận được trạng thái bài. Bấm lại để kiểm tra.');
  await finish.click();
  await expect(page.locator('#completion')).toHaveText('Xong');
  await expect(page.locator('#notice')).toHaveText('Đã đánh dấu xong bài.');
  expect(writes).toBe(1);
});
