import { simulatePlayer } from './fixtures/simulated-player.mjs';
import { createHash } from 'node:crypto';
import { deskReady, lessonWork, openBook } from './room.mjs';
import { openLessonSummary } from './lesson-summary.mjs';
import { ASSISTED_LESSONS, FRAMED_WAV_LESSONS, DICTATION_RETRY_LESSON, HELP_PANEL_LISTENING_LESSON, KEYBOARD_LISTENING_LESSONS, LISTENING_LESSON, TRANSCRIPT, TRANSCRIPT_LIFECYCLE_LESSON, VOICE_HASHES, WAV_BYTES, WAV_LESSONS, WAV_SECONDS } from './fixtures/listening.mjs';
import { expect, test } from '@playwright/test';
import { routeMetrics } from './route-metrics.mjs';

const lessonUrl = '/api/lessons/' + LISTENING_LESSON;
const itemUrl = lessonUrl + '/items/i1';
const source = (hash, lesson = LISTENING_LESSON) => '/api/audio/' + hash + '?lesson=' + lesson;
const voiceSrc = { f: source(VOICE_HASHES.f), m: source(VOICE_HASHES.m) };

// The desk's decorative weather widget is independent from listening.
test.beforeEach(async ({ context }) => {
  await context.route('**/api/ambient*', route => route.fulfill({ json: { weather: null, moon: null } }));
});

test('nghe, đổi giọng, nghe chậm và mở lời thoại', async ({ page, context, browserName }, info) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Người học thử/ }).tap();
  await deskReady(page);

  const deskSnapshot = routeMetrics(page);
  await page.goto('/');
  await deskReady(page);
  await expect(page.getByRole('main').getByRole('link')).toHaveCount(0);
  const { gzip, chunks } = await deskSnapshot();
  console.log(JSON.stringify({ project: info.project.name, desk: { gzip, chunks } }));
  expect(gzip).toBeGreaterThan(0);
  expect(gzip).toBeLessThanOrEqual(180_000);

  const heardRequests = [];
  const plays = [];
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith('/api/audio/')) heardRequests.push({
      url: path + new URL(response.url()).search, status: response.status(), range: response.request().headers().range,
    });
    if (path === itemUrl + '/plays' && response.ok()) plays.push(response.request().postDataJSON().slow);
  });
  const clips = await Promise.all(Object.values(voiceSrc).map(async src => {
    const clip = await context.request.get(src, { headers: { Range: 'bytes=0-4095' } });
    expect(clip.status()).toBe(206);
    expect(clip.headers()['content-range']).toMatch(/^bytes 0-4095\/\d+$/);
    return clip.body();
  }));
  expect(clips[0].equals(clips[1])).toBe(false);
  const savedPlays = async () => (await (await context.request.get(lessonUrl)).json()).lesson.listen_log.i1;

  await openBook(page, 'Đọc về hệ thống');
  await lessonWork(page).locator('a[href="/?bai2='+LISTENING_LESSON+'"]').tap();
  await expect(page.getByRole('button', { name: 'Bắt đầu bài' })).toBeVisible();
  expect(heardRequests).toHaveLength(0);
  await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();
  const article = page.locator('article.lesson-item:visible');
  const play = article.getByRole('button', { name: 'Phát âm thanh' });
  await expect(play).toBeVisible();
  expect(await play.boundingBox()).toMatchObject({ width: 56, height: 56 });
  await expect(article.getByRole('progressbar', { name: 'Tiến độ nghe' })).toHaveAttribute('aria-valuenow', '0');
  await expect(article.getByRole('button', { name: 'Giọng nữ' })).toHaveAttribute('aria-pressed', 'true');
  const media = article.locator('audio');
  await expect(media).toHaveAttribute('preload', 'none');
  await expect.poll(() => heardRequests).toEqual(expect.arrayContaining([
    { url: voiceSrc.f, status: 206, range: 'bytes=0-65535' },
    { url: source(VOICE_HASHES.next), status: 206, range: 'bytes=0-65535' },
  ]));
  await expect(article.getByText('Còn 2 lượt nghe')).toBeVisible();
  const screenshot = async (name) => {
    if (info.project.name !== 'iphone-13' || !process.env.L5_SCREENSHOTS) return;
    await expect(page.locator('html')).not.toHaveAttribute('data-lesson-turn', /.+/);
    await article.getByRole('heading').evaluate(node => node.scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.screenshot({ path: `${process.env.L5_SCREENSHOTS}/${name}.png` });
  };
  await screenshot('01-chua-nghe');

  // Linux WebKit may lack a usable media sink. Only simulate media events on that platform.
  const simulated = browserName === 'webkit' && process.platform === 'linux';
  if (simulated) {
    console.log('Linux WebKit: UI/media events and Range responses only.');
    await media.evaluate(simulatePlayer);
  }
  await play.tap();
  await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();
  expect(await media.evaluate(node => [node.playbackRate, node.preservesPitch])).toEqual([1, true]);
  await screenshot('02-dang-phat');
  if (simulated) await media.dispatchEvent('ended');
  await expect(article.getByText('Còn 1 lượt nghe')).toBeVisible();
  await expect.poll(savedPlays).toBe(1);

  const voiceButton = article.getByRole('button', { name: 'Giọng nam', exact: true });
  await voiceButton.tap();
  await expect(voiceButton).toHaveAttribute('aria-pressed', 'true');
  await expect(voiceButton).toBeEnabled();
  await expect(media).toHaveAttribute('src', voiceSrc.m);
  const origin = new URL(page.url()).origin;
  const settingsUrl = '/api/learners/me/settings';
  expect((await (await context.request.get(settingsUrl)).json()).settings.preferences.listeningVoice).toBe('m');
  await expect(article.getByText('Còn 1 lượt nghe')).toBeVisible();
  // WebKit can fetch media outside Playwright's page routes on macOS.
  await media.evaluate(node => {
    node.play = async () => { throw new Error('Simulated interrupted playback'); };
  });
  await play.tap();
  const retry = article.getByRole('button', { name: 'Phát lại', exact: true });
  await expect(retry).toBeVisible();
  expect(await savedPlays()).toBe(1);
  await media.evaluate(node => { delete node.play; });
  if (simulated) await media.evaluate(simulatePlayer);
  await retry.focus();
  await page.keyboard.press('r');
  await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();
  expect(await media.evaluate(node => [node.playbackRate, node.preservesPitch])).toEqual([0.9, true]);
  if (simulated) await media.dispatchEvent('ended');
  await expect(article.getByText('Còn 1 lượt nghe')).toBeVisible();
  expect(await savedPlays()).toBe(1);

  const slow = article.getByRole('button', { name: 'Nghe chậm' });
  await expect(slow).toHaveAttribute('aria-pressed', 'false');
  await slow.tap();
  await expect(slow).toHaveAttribute('aria-pressed', 'true');
  await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();
  expect(await media.evaluate(node => [node.playbackRate, node.preservesPitch])).toEqual([0.8, true]);
  if (simulated) await media.dispatchEvent('ended');
  await expect(article.getByRole('button', { name: 'Nghe thêm (tính là gợi ý)' })).toBeVisible();
  await expect.poll(() => plays).toEqual([false, true]);
  expect(await savedPlays()).toBe(2);
  await screenshot('03-het-luot');

  const reveal = article.getByRole('button', { name: 'Lời thoại', exact: true }).first();
  await reveal.tap();
  const confirm = article.getByRole('alertdialog');
  await expect(confirm).toHaveAccessibleName('Xem lời thoại bây giờ thì câu này tính là đã dùng gợi ý nha.');
  await expect(confirm.getByRole('button', { name: 'Thôi' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Thôi' }).tap();
  await expect(reveal).toBeFocused();
  await expect(article.locator('p[lang="de-DE"]').filter({ hasText: TRANSCRIPT })).toHaveCount(0);
  await article.getByRole('textbox', { name: 'Bài làm của bạn' }).fill(TRANSCRIPT);
  const beforeSubmit = page.waitForResponse(response => response.url().endsWith(itemUrl + '/reveal') && response.ok());
  await reveal.tap();
  await confirm.getByRole('button', { name: 'Mở xem', exact: true }).tap();
  expect(await (await beforeSubmit).json()).toMatchObject({ transcript: TRANSCRIPT, support: 'hint2' });
  await expect(confirm).toHaveCount(0);
  await expect(article.locator('p[lang="de-DE"]').filter({ hasText: TRANSCRIPT })).toBeVisible();
  await screenshot('04-loi-thoai');

  // Exercise the real profile form and the reader's text-only setting.
  await expect.poll(async () => (await (await context.request.get(lessonUrl)).json()).lesson.draft.i1?.answer).toBe(TRANSCRIPT);
  const currentUrl = page.url();
  await page.goto('/');
  await page.getByRole('button', { name: 'Đổi người', exact: true }).tap();
  await page.getByRole('button', { name: 'Hồ sơ', exact: true }).tap();
  const form = page.getByRole('form', { name: 'Cài đặt cá nhân' });
  await form.getByLabel('Thay âm thanh bằng chữ').check();
  await form.getByRole('button', { name: 'Lưu', exact: true }).tap();
  await expect(form.getByText('Đã lưu.', { exact: true })).toBeVisible();
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 Zalo' }));
  await page.goto(currentUrl);
  await expect(page.getByText('Mở bằng Safari/Chrome để dùng đầy đủ')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sao chép liên kết' })).toBeVisible();
  await expect(article.getByRole('heading')).toHaveAttribute('data-question-number', '1');
  await expect(article.locator('p[lang="de-DE"]').filter({ hasText: TRANSCRIPT })).toBeVisible();
  await expect(media).toHaveCount(0);
  const preferences = (await (await context.request.get(settingsUrl)).json()).settings.preferences;
  expect(preferences.listeningVoice).toBe('m');
  expect(preferences.replaceAudioWithText).toBe(true);

  expect((await context.request.patch(settingsUrl, {
    headers: { origin }, data: { preferences: { ...preferences, replaceAudioWithText: false } },
  })).ok()).toBe(true);
  await page.reload();
  await expect(article.getByRole('heading')).toHaveAttribute('data-question-number', '1');
  await expect(article.getByRole('button', { name: 'Nghe thêm (tính là gợi ý)' })).toBeVisible();
  await expect(media).toHaveAttribute('src', voiceSrc.m);
  expect(await savedPlays()).toBe(2);

  await page.getByRole('button', { name: 'Câu tiếp', exact: true }).tap();
  await expect(article.getByRole('heading')).toHaveAttribute('data-question-number', '2');
  const before = page.waitForResponse(response => response.url().endsWith(lessonUrl + '/items/i2/reveal') && response.ok());
  await reveal.tap();
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Mở xem', exact: true }).tap();
  expect(await (await before).json()).toMatchObject({ transcript: TRANSCRIPT, support: 'hint2' });
  await expect(article.locator('p[lang="de-DE"]').filter({ hasText: TRANSCRIPT })).toBeVisible();
  await article.getByRole('textbox', { name: 'Bài làm của bạn' }).fill(TRANSCRIPT);
  const second = page.waitForResponse(response => response.url().endsWith(lessonUrl + '/submissions') && response.request().method() === 'POST' && response.ok());
  await (await openLessonSummary(page)).getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
  expect((await (await second).json()).submission.attempts).toEqual([
    expect.objectContaining({ item_id: 'i1', support: 'hint2' }),
    expect.objectContaining({ item_id: 'i2', support: 'hint2' }),
  ]);
});

// Read the first audio-destination 200 through WebKit's existing response handle after the test.
const fixtureSha = {
  '0.8': '6e7854e47d5ded45985aa313bbf661a73aa4ffe60cd0bf6047b9952923256550',
  '0.9': '4bcd706d0ca5c4304c00229988c518ff9d4a33f6413fa0dbb49b25df52ffe3d7',
};
async function wavReceipt(first, count, rate, capture) {
  const evidence = { count, fixed: null, chunked: null, length: null,
    bodyBytes: null, riff: null, matches: null };
  if (!first) return evidence;
  const { row, res } = first;
  const headers = res.headers();
  evidence.fixed = headers['x-e2e-wav-fixed'] === '1';
  evidence.length = row.contentLength;
  if (headers['transfer-encoding'] !== undefined)
    evidence.chunked = /\bchunked\b/i.test(headers['transfer-encoding']);
  if (row.finishedMs == null || row.failedMs != null || row.fromServiceWorker !== false ||
      (row.contentLength !== null && row.contentLength > WAV_BYTES)) return evidence;
  // A missing inspector body is inconclusive. Bound only post-assertion evidence collection.
  const budget = AbortSignal.timeout(1500);
  const bytes = await Promise.race([
    res.body().catch(() => null),
    new Promise(resolve => budget.addEventListener('abort', () => resolve(null), { once: true })),
  ]);
  if (!bytes) return evidence;
  evidence.bodyBytes = bytes.length;
  evidence.riff = bytes.subarray(0, 44).equals(Buffer.from(
    '52494646240b130057415645666d74201000000001000100c05d000080bb00000200100064617461000b1300', 'hex'));
  evidence.matches = createHash('sha256').update(bytes).digest('hex') === fixtureSha[rate];
  if (count === 1 && bytes.length === WAV_BYTES && evidence.riff && evidence.matches) capture?.(bytes);
  return evidence;
}

// Post-assertion controls on the verified synthetic iPhone arms only. No lesson handlers in this frame.
async function directWav(page, url, rate, bytes, seek, byteBody = false) {
  if (new URL(page.url()).origin !== new URL(url).origin) return null;
  const host = await page.evaluateHandle(() => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;top:0;left:0;width:180px;height:80px;z-index:2147483647';
    return document.body.appendChild(frame);
  });
  const responses = [];
  let frame, probe;
  const requests = new Set();
  function track(req) {
    if (req.url() !== url || req.method() !== 'GET' || req.headers()['sec-fetch-dest'] !== 'audio') return;
    try { if (req.frame() === frame) requests.add(req); } catch { requests.add(null); }
  }
  function collect(res) {
    if (res.url() !== url) return;
    try {
      const req = res.request();
      if (req.method() === 'GET' && req.headers()['sec-fetch-dest'] === 'audio' && req.frame() === frame)
        responses.push(res);
    } catch { responses.push(null); }
  }
  try {
    frame = await host.contentFrame();
    if (!frame || frame.parentFrame() !== page.mainFrame() || frame.url() !== 'about:blank') return null;
    probe = await frame.evaluateHandle(async ({ encoded, expected }) => {
      const data = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      if (Array.from(digest, x => x.toString(16).padStart(2, '0')).join('') !== expected) return null;
      const blob = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
      return {
        prepare([src, compareSeek]) {
          const audio = document.createElement('audio');
          const button = document.createElement('button');
          button.textContent = 'Play';
          document.body.replaceChildren(button, audio);
          const sample = () => ({
            duration: Number.isFinite(audio.duration) ? audio.duration : null,
            time: audio.currentTime, ended: audio.ended, paused: audio.paused, error: audio.error?.code ?? 0,
          });
          this.result = new Promise(resolve => {
            const row = { trusted: false, metadata: null, playing: null };
            let done = false;
            const finish = reason => {
              if (done) return;
              done = true;
              if (row.seek) {
                row.seek.stop = reason;
                row.seek.final = point();
                resolve(row);
              } else resolve({ ...row, reason, final: sample() });
              audio.pause();
            };
            audio.onloadedmetadata = () => { row.metadata ??= sample(); };
            audio.onplaying = () => { row.playing ??= sample(); };
            // Only after the original direct first-play control advances. No Learn handlers here.
            let phase = '', start = 0;
            const point = () => [Math.round(performance.now() - start), Math.round(audio.currentTime * 1000),
              audio.readyState, +audio.seeking, +audio.paused, +audio.ended, audio.playbackRate,
              +audio.preservesPitch, audio.error?.code ?? 0];
            const mark = name => { row.seek.events[phase + name] ??= point(); };
            const progress = () => {
              if (done || audio.seeking || audio.paused || audio.ended || audio.error) return;
              if (phase === 'tail' && row.seek.events.tailseeked && audio.currentTime > 23.1) {
                mark('advanced');
                audio.pause();
                phase = 'zero';
                mark('pause');
                audio.currentTime = 0;
              } else if (phase === 'slow' && audio.currentTime > 0.1) {
                mark('advanced');
                if (row.seek.events.slowplaying) finish('advanced');
              }
            };
            const observe = event => {
              if (done) return;
              try {
                if (event.type !== 'timeupdate') mark(event.type);
                if (phase === 'zero' && event.type === 'seeked' && !audio.seeking) {
                  if (!audio.paused || audio.currentTime !== 0) return finish('invalid-zero');
                  phase = 'slow';
                  audio.playbackRate = 0.8;
                  audio.preservesPitch = true;
                  mark('request');
                  void audio.play().catch(() => finish('rejected'));
                } else if (event.type === 'timeupdate' || event.type === 'playing' || event.type === 'seeked') {
                  progress();
                }
              } catch { finish('invalid'); }
            };
            audio.ontimeupdate = () => {
              if (done || phase || !row.playing || audio.paused || audio.ended || !(audio.currentTime > 0.1)) return;
              if (!compareSeek || audio.duration !== 26 || audio.playbackRate !== 1 || audio.seeking)
                return finish('advanced');
              row.reason = 'advanced';
              row.final = sample();
              row.seek = { events: {} };
              start = performance.now();
              phase = 'tail';
              for (const name of ['seeking', 'seeked', 'canplay', 'play', 'playing', 'waiting', 'stalled', 'timeupdate'])
                audio.addEventListener(name, observe);
              AbortSignal.timeout(10000).addEventListener('abort', () => finish('seek-limit'), { once: true });
              mark('request');
              try { audio.currentTime = 23; } catch { finish('invalid'); }
            };
            audio.onerror = () => finish('error');
            audio.onended = () => finish('ended');
            button.onclick = event => {
              row.trusted = event.isTrusted;
              if (!row.trusted || done) return finish('invalid');
              void audio.play().catch(() => finish('rejected'));
            };
            AbortSignal.timeout(3000).addEventListener('abort', () => { if (!phase) finish('limit'); }, { once: true });
            audio.preload = 'none';
            audio.src = src ?? blob;
          });
        },
        async decode() {
          const ctx = new OfflineAudioContext(1, 1, 24000);
          const buffer = await ctx.decodeAudioData(data.buffer.slice(0));
          const pcm = new DataView(data.buffer, 44);
          const samples = buffer.getChannelData(0);
          const match = samples.length * 2 === pcm.byteLength &&
            samples.every((sample, i) => sample === pcm.getInt16(i * 2, true) / 32768);
          return { channels: buffer.numberOfChannels, hz: buffer.sampleRate, frames: buffer.length, match };
        },
        release() { URL.revokeObjectURL(blob); },
      };
    }, { encoded: bytes.toString('base64'), expected: fixtureSha[rate] });
    if (!await probe.evaluate(p => !!p)) return null;
    const out = { blobFirst: rate === 0.8 };
    if (seek) page.on('request', track);
    page.on('response', collect);
    for (const kind of byteBody ? ['http'] : out.blobFirst ? ['blob', 'http'] : ['http', 'blob']) {
      try {
        await probe.evaluate((p, src) => p.prepare(src), [kind === 'http' ? url : null, seek]);
        await frame.getByRole('button', { name: 'Play', exact: true }).tap({ timeout: 2000 });
        out[kind] = await probe.evaluate(p => p.result);
      } catch { out[kind] = null; }
    }
    const bounded = task => Promise.race([task.catch(() => null), new Promise(resolve =>
      AbortSignal.timeout(1500).addEventListener('abort', () => resolve(null), { once: true }))]);
    // Seeking may add native 206s. Never count them as extra full bodies.
    const full = seek ? responses.filter(r => r?.status() === 200) : responses;
    const res = full.length === 1 ? full[0] : null;
    out.full = full.length;
    if (seek) {
      const headers = res?.headers() ?? {};
      out.fixed = headers['x-e2e-wav-fixed'] === '1';
      if (byteBody || out.fixed) {
        out.byteBody = headers['x-e2e-wav-bytes'] === '1';
        out.ranges = headers['accept-ranges'] === 'bytes';
        out.etag = headers.etag === '"' + new URL(url).pathname.split('/').pop() + '"';
      }
      out.length = Number(headers['content-length']) || null;
      out.chunked = /\bchunked\b/i.test(headers['transfer-encoding'] ?? '');
      const parts = responses.filter(r => r !== res);
      out.parts = parts.length > 4 ? null : await bounded(Promise.all(parts.map(async r => {
        if (!r || r.status() !== 206 || r.fromServiceWorker() || r.headers()['content-encoding']) return null;
        const range = r.headers()['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        const request = r.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        if (!range || !request || +range[3] !== bytes.length) return null;
        const lo = +range[1], hi = +range[2];
        if (lo !== +request[1] || hi < lo || hi !== Math.min(+(request[2] || bytes.length - 1), bytes.length - 1))
          return null;
        return [lo, hi, (await r.body()).equals(bytes.subarray(lo, hi + 1))];
      })));
    }
    out.count = responses.length;
    out.status = res?.status() ?? null;
    out.sameBytes = null;
    if (res?.status() === 200 && !res.fromServiceWorker() && res.headers()['content-type'] === 'audio/wav' &&
        /\bno-store\b/i.test(res.headers()['cache-control'] ?? '') && !res.headers()['content-range'] &&
        !res.headers()['content-encoding'] && !res.request().headers().range)
      out.sameBytes = await bounded(res.body().then(body => body.equals(bytes)));
    if (byteBody) delete out.blobFirst;
    else out.decode = await bounded(probe.evaluate(p => p.decode()));
    if (seek) out.stable = responses.length === out.count && requests.size === out.count &&
      responses.every(r => r && requests.has(r.request()));
    return out;
  } finally {
    if (seek) page.off('request', track);
    page.off('response', collect);
    await probe?.evaluate(p => p?.release()).catch(() => {});
    await probe?.dispose().catch(() => {});
    await host.evaluate(node => node.remove()).catch(() => {});
    await host.dispose().catch(() => {});
  }
}

// Same lesson document, before Start. Both arms hash the same bytes and tap the same button.
// Only the warm arm starts native playback. No second HTTP request or Web Audio decode.
async function primeWav(page, warm, bytes, rate) {
  await page.getByRole('button', { name: 'Bắt đầu bài', exact: true }).waitFor();
  const gate = await page.evaluateHandle(async ({ warm, encoded, expected, seconds }) => {
    const data = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    if (Array.from(hash, x => x.toString(16).padStart(2, '0')).join('') !== expected ||
        document.querySelector('audio,video') || window.__wavStarts.length) return null;
    const url = URL.createObjectURL(new Blob([data], { type: 'audio/wav' }));
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'WAV probe';
    button.style.cssText = 'position:fixed;top:0;left:0;width:160px;height:60px;z-index:2147483647';
    document.body.appendChild(button);
    const result = new Promise(resolve => {
      let audio, tap, duration, playing, done = false;
      const finish = ok => {
        if (done) return;
        done = true;
        const end = Math.round(performance.now());
        const starts = window.__wavStarts;
        const row = [starts.length, end - tap, duration, playing, audio?.currentTime];
        audio?.pause();
        audio?.remove();
        button.remove();
        URL.revokeObjectURL(url);
        const onlyProbe = starts.every(node => node === audio);
        starts.length = 0;
        resolve({ ok: ok && onlyProbe, end, row });
      };
      button.onclick = event => {
        if (!event.isTrusted || window.__wavStarts.length || tap !== undefined) return finish(false);
        tap = Math.round(performance.now());
        if (!warm) return finish(true);
        audio = document.createElement('audio');
        document.body.appendChild(audio);
        audio.onloadedmetadata = () => { duration = audio.duration; };
        audio.onplaying = () => { playing ??= audio.currentTime; };
        audio.ontimeupdate = () => {
          if (audio.currentTime > playing + 0.1)
            finish(duration === seconds && audio.duration === seconds && !audio.paused && !audio.ended && !audio.error);
        };
        audio.onerror = audio.onended = () => finish(false);
        audio.preload = 'none';
        audio.src = url;
        void audio.play().catch(() => finish(false));
      };
      AbortSignal.timeout(3000).addEventListener('abort', () => finish(false), { once: true });
    });
    return { result };
  }, { warm, encoded: bytes.toString('base64'), expected: fixtureSha[rate], seconds: WAV_SECONDS });
  if (!await gate.evaluate(g => !!g)) return null;
  await page.getByRole('button', { name: 'WAV probe', exact: true }).tap({ timeout: 2000 });
  return gate.evaluate(g => g.result);
}

// Identical first outcome read AFTER the visible playing indicator, even in the names-only arm.
async function contextRow(media, stop, prime, reads) {
  const sample = await media.evaluate(async node => {
    const read = () => {
      const row = [node.duration, node.currentTime, +node.ended, +node.paused, Math.round(performance.now())];
      return !node.error && !node.seeking && node.playbackRate === 1 && node.preservesPitch === true ? row : null;
    };
    const start = read();
    if (!start) return null;
    if (!start[2]) await new Promise(resolve => {
      const signal = AbortSignal.timeout(3000);
      signal.addEventListener('abort', resolve, { once: true });
      node.addEventListener('timeupdate', () => {
        if (node.currentTime > start[1] + 0.1 || node.ended || node.error) resolve();
      }, { signal });
    });
    return [start, read()];
  });
  const { media: trace, http, receipt, setupMs, unreadable, dropped } = await stop(false);
  if (!sample?.[1] || !trace?.present || !trace.firstConnected || unreadable || dropped || trace.unreadable || trace.dropped) return null;
  for (const point of sample) point[4] -= trace.zero;
  const events = trace.events;
  if (events.some(e => e.generation !== 1 || !e.connected || e.error || ('durationUs' in e) !== reads ||
      ['error', 'abort', 'emptied', 'seeking', 'slow-tap', 'resume-tap', 'pause-tap'].includes(e.event))) return null;
  const at = name => events.findIndex(e => e.event === name);
  const steps = ['loadstart', 'play-tap', 'play', 'loadedmetadata', 'playing', 'final'].map(at);
  if (steps.some((index, i) => index < 0 || (i && index <= steps[i - 1])) ||
      steps.slice(0, 4).some(i => events.filter(e => e.event === events[i].event).length !== 1)) return null;
  const prefix = http.filter(r => r.status === 206);
  const full = http.filter(r => r.audioDest && r.status === 200);
  if (prefix.length !== 1 || full.length !== 1 || http.some(r => r.kind !== 'wav' || r.failedMs != null ||
      r.finishedMs == null || r.fromServiceWorker !== false || (r !== prefix[0] && r !== full[0] && r.status !== 0)) ||
      prefix[0].resource !== 'fetch' || !prefix[0].noStore || receipt.count !== 1 || receipt.fixed !== false ||
      !receipt.riff || !receipt.matches || receipt.bodyBytes !== WAV_BYTES) return null;
  return { prime: prime.row, sample, setupMs, sincePrime: trace.zero - prime.end,
    events: steps.map(i => events[i].ms), metadata: events[steps[3]].durationUs ?? null,
    net: http.map(r => [r.status, r.resource, r.ms, r.finishedMs]),
    receipt: [receipt.bodyBytes, receipt.riff, receipt.matches, receipt.chunked, receipt.length] };
}

// Post-failure only. Each side uses a fresh Learn profile session so saved reader positions cannot skip Start.
async function zeroWav(browser, src, reveal, rate, mode, cell) {
  const { baseURL, viewport, screen, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use;
  const lesson = WAV_LESSONS.find(row => row.rate === rate && source(row.hash, row.id) === src);
  const valid = cell ? ['names', 'reads'].includes(mode) && cell.bytes.length === WAV_BYTES : ['forward', 'omit'].includes(mode);
  if (!lesson || !valid || !/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL) || browser.browserType().name() !== 'webkit') return null;
  const context = await browser.newContext({ baseURL, viewport, screen, userAgent, deviceScaleFactor, isMobile, hasTouch });
  let closing;
  const close = () => closing ??= context.close().catch(() => {});
  const limit = AbortSignal.timeout(20_000);
  limit.addEventListener('abort', close, { once: true });
  try {
    await context.route('**/api/ambient*', route => route.fulfill({ json: { weather: null, moon: null } }));
    const page = await context.newPage();
    let early = 0, prime, observing = false;
    if (cell) {
      await page.addInitScript(() => {
        window.__wavStarts = [];
        window.__wavWatch = new AbortController();
        for (const name of ['loadstart', 'play', 'playing']) document.addEventListener(name, e => {
          if (e.target instanceof HTMLMediaElement && window.__wavStarts.length < 4) window.__wavStarts.push(e.target);
        }, { capture: true, passive: true, signal: window.__wavWatch.signal });
      });
      page.on('request', req => { if (!observing && req.url().startsWith(baseURL + '/api/audio/')) early++; });
    }
    await page.goto('/');
    await page.getByRole('button', { name: /Người học thử/ }).tap();
    await deskReady(page);
    if (cell && !await page.evaluate(() => window.__wavStarts.length === 0)) return null;
    let writes = 0;
    page.on('request', req => {
      if (req.method() !== 'GET' && req.url().startsWith(baseURL + '/api/lessons/')) writes++;
    });
    await page.goto('/?bai2=' + lesson.id);
    if (page.url() !== baseURL + '/?bai2=' + lesson.id) return null;
    if (cell) {
      prime = await primeWav(page, cell.warm, cell.bytes, rate);
      if (early || !prime?.ok || prime.row[0] !== (cell.warm ? 3 : 0)) return { invalidPrime: prime?.row ?? null };
      if (!await page.evaluate(() => {
        window.__wavWatch.abort();
        return !window.__wavStarts.length && !document.querySelector('audio,video');
      })) return null;
    }
    const stop = await observeWav(page, src, reveal, rate, 'A', mode);
    if (cell && early) return null;
    observing = true;
    const [prefix] = await Promise.all([
      page.waitForResponse(r => r.url() === baseURL + src && r.request().headers().range === 'bytes=0-65535', { timeout: 10_000 }),
      page.getByRole('button', { name: 'Bắt đầu bài' }).tap(),
    ]);
    if (prefix.status() !== 206 || prefix.headers()['content-range'] !== `bytes 0-65535/${WAV_BYTES}`) return null;
    const article = page.locator('article.lesson-item:visible');
    const media = article.locator('audio');
    if (await media.getAttribute('src') !== src) return null;
    await article.getByRole('button', { name: 'Phát âm thanh', exact: true }).tap();
    await article.getByText('Đang phát', { exact: true }).waitFor();
    if (cell) {
      const row = await contextRow(media, stop, prime, mode === 'reads');
      const sameDocument = await page.evaluate(() => window.__wavWatch.signal.aborted);
      return writes || limit.aborted || !sameDocument ? null : row;
    }
    const first = await media.evaluate(async node => {
      const reading = [node.duration, node.playbackRate, node.preservesPitch, node.currentTime];
      if (!node.ended && !node.error) await new Promise(resolve => {
        const signal = AbortSignal.timeout(3000);
        signal.addEventListener('abort', resolve, { once: true });
        node.addEventListener('timeupdate', () => {
          if (node.currentTime > reading[3] + 0.1 || node.ended || node.error) resolve();
        }, { signal });
      });
      return [...reading, node.currentTime];
    });
    const { media: trace, http, receipt, setupMs, unreadable, dropped } = await stop(false);
    if (!trace?.present || !trace.firstConnected || writes || unreadable || dropped || trace.unreadable || trace.dropped) return null;
    const events = trace.events.filter(e => e.event !== 'timeupdate').map(e => [
      e.event, e.seq, e.ms, e.durationUs, e.positionMs, e.ready, e.paused, e.ended, e.rate, e.seeking,
    ]);
    if (trace.events.some(e => e.generation !== 1 || !e.connected || e.error)) return null;
    const net = http.map(r => [r.kind, r.resource, r.audioDest, r.status, r.ms, r.finishedMs, r.failedMs, r.noStore, r.fromServiceWorker]);
    return { mode, first, setupMs, events, net, receipt };
  } finally {
    limit.removeEventListener('abort', close);
    await close();
  }
}

async function observeWav(page, src, reveal, authoredRate, arm, mode) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const handle = await page.evaluateHandle(({ path, mode }) => {
    const zero = performance.now();
    const events = [], phases = {};
    const controller = new AbortController();
    const options = { capture: true, passive: true, signal: controller.signal };
    const matches = node => node instanceof HTMLAudioElement && node.getAttribute('src') === path;
    const numeric = value => Number.isFinite(value) ? value : null;
    const ms = seconds => Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
    const ranges = r => [numeric(r.length), ...Array.from({ length: Math.min(r.length, 2) },
      (_, i) => [ms(r.start(i)), ms(r.end(i))])];
    let first, last, generation = 0, seq = 0, slow = false, unreadable = 0;

    function sample(node, event) {
      if (!matches(node)) return;
      first ??= node;
      if (node !== last) { last = node; generation++; }
      const time = Math.round(performance.now() - zero);
      if (mode === 'names') {
        if (++seq <= 24) events.push({ seq, ms: time, event, generation, connected: !!node.isConnected });
        return;
      }
      // In the actual test record only events until cleanup, after assertions.
      // Keep explicit comparison modes unchanged.
      const snapshot = mode || event === 'final';
      const duration = snapshot ? node.duration : null;
      const micros = Number.isFinite(duration) && duration >= 0 ? Math.round(duration * 1_000_000) : null;
      const durationUs = Number.isSafeInteger(micros) ? micros : null;
      const positionMs = snapshot ? ms(node.currentTime) : null;
      seq++;
      // Preserve first transitions and break ties within each millisecond.
      if (event !== 'timeupdate' && event !== 'final') {
        const phase = slow && !event.endsWith('-tap') ? 'slow-' + event : event;
        phases[phase] ??= [time, seq, durationUs, positionMs];
      }
      events.push(snapshot ? {
        seq, ms: time, event, generation, durationUs, positionMs,
        rate: numeric(node.playbackRate), connected: !!node.isConnected,
        ready: numeric(node.readyState), network: numeric(node.networkState), error: numeric(node.error?.code ?? 0),
        seeking: !!node.seeking, paused: !!node.paused, ended: !!node.ended,
        buffered: ranges(node.buffered), seekable: ranges(node.seekable),
      } : { seq, ms: time, event, generation, connected: !!node.isConnected });
      if (events.length > 24) {
        const index = events.findIndex(entry => entry.event === 'timeupdate');
        events.splice(index < 0 ? 0 : index, 1);
      }
    }
    const listen = (name, fn) => document.addEventListener(name, event => {
      try { fn(event); } catch { unreadable++; }
    }, options);
    for (const name of ['loadstart', 'loadedmetadata', 'durationchange', 'play', 'playing', 'pause', 'ratechange', 'seeking',
      'seeked', 'timeupdate', 'waiting', 'stalled', 'emptied', 'abort', 'error', 'ended']) {
      listen(name, e => sample(e.target, name));
    }
    listen('click', e => {
      const button = e.target.closest?.('button');
      const node = button?.closest('article.lesson-item')?.querySelector('audio');
      if (!matches(node)) return;
      const label = button.getAttribute('aria-label');
      if (label === 'Nghe chậm') { slow = true; sample(node, 'slow-tap'); }
      if (label === 'Tạm dừng') sample(node, 'pause-tap');
      if (label === 'Phát âm thanh' || label === 'Nghe tiếp') sample(node, slow ? 'resume-tap' : 'play-tap');
      if (mode === 'names' || mode === 'reads') {
        if (!e.isTrusted || label !== 'Phát âm thanh' || node.getAttribute('preload') !== 'none' ||
            node.parentElement.querySelector('[role=status] .sr-only')?.textContent !== 'Còn 2 lượt nghe') unreadable++;
        return;
      }
      // Intercept one synchronous write on this element only. Restore before delegating or omitting it.
      if (!mode || slow || label !== 'Phát âm thanh' || !e.isTrusted || phases.play || node !== first ||
          node.preload !== 'none' || Object.hasOwn(node, 'currentTime') ||
          node.parentElement.querySelector('[role=status] .sr-only')?.textContent !== 'Còn 2 lượt nghe') return;
      const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
      if (!native?.get || !native.set) return;
      const restore = () => Object.getOwnPropertyDescriptor(node, 'currentTime')?.set === intercept &&
        Reflect.deleteProperty(node, 'currentTime');
      function intercept(value) {
        if (restore() && this === node && value === 0 && e.eventPhase !== Event.NONE &&
            matches(node) && node.isConnected && node.paused &&
            node.readyState === 0 && node.currentTime === 0 && !node.seeking && !node.ended &&
            Number.isNaN(node.duration) && phases['play-tap']?.[1] === seq) {
          try {
            sample(node, mode === 'omit' ? 'zero-omit' : 'zero-forward');
            if (mode === 'omit') return;
          } catch { unreadable++; }
        }
        return native.set.call(this, value);
      }
      Object.defineProperty(node, 'currentTime', { configurable: true, get: native.get, set: intercept });
      controller.signal.addEventListener('abort', restore, { once: true });
    });
    return failed => {
      controller.abort();
      if (!failed) return;
      const current = Array.from(document.querySelectorAll('article.lesson-item audio'))
        .find(node => matches(node) && !node.closest('[hidden], [inert]'));
      try { sample(current, 'final'); } catch { unreadable++; }
      return { phases, events, dropped: seq - events.length, unreadable, firstConnected: first ? !!first.isConnected : null, present: !!current,
        ...((mode === 'names' || mode === 'reads') && { zero: Math.round(zero) }) };
    };
  }, { path: src, mode }).catch(() => null);
  // Browser zero falls between 0 and setupMs on the request clock.
  const setupMs = elapsed();
  const wav = new URL(src, page.url()).href;
  const support = new URL(reveal, page.url()).href;
  const http = [], pending = new WeakMap();
  let firstAudio, audioCount = 0;
  const targets = arm === 'B' ? FRAMED_WAV_LESSONS : WAV_LESSONS;
  const local = new URL(wav).hostname === '127.0.0.1' && new URL(wav).protocol === 'http:' &&
    targets.some(item => item.rate === authoredRate && src === source(item.hash, item.id));
  let dropped = 0, unreadable = 0;
  function request(req) {
    const audio = req.url() === wav && req.method() === 'GET';
    if (!audio && !(req.url() === support && req.method() === 'POST')) return;
    // Keep Playwright's label. WebKit can report an audio element's request as "other".
    const type = req.resourceType();
    const resource = ['fetch', 'other', 'media'].includes(type) ? type : 'unknown';
    const headers = audio ? req.headers() : {};
    const dest = headers['sec-fetch-dest'];
    const audioDest = ['audio', 'video', 'empty'].includes(dest) ? dest === 'audio' : null;
    const range = headers.range;
    const match = typeof range === 'string' && /^bytes=(\d{0,10})-(\d{0,10})$/i.exec(range);
    const row = { ms: elapsed(), kind: audio ? 'wav' : 'support', resource, audioDest,
      bytes: match && (match[1] || match[2]) ? match.slice(1).map(part => part ? Number(part) : null) : null };
    // Retain the first requests, the support save and later requests during rewind.
    if (http.length === 16) {
      const index = http.findIndex((entry, i) => i >= 3 && entry.kind === 'wav');
      http.splice(index < 0 ? 3 : index, 1);
      dropped++;
    }
    http.push(row);
    pending.set(req, row);
  }
  function response(res) {
    const row = pending.get(res.request());
    if (!row) return;
    const status = res.status();
    row.status = Number.isInteger(status) && status >= 0 && status <= 599 ? status : null;
    row.responseMs = elapsed();
    if (row.kind !== 'wav') return;
    // Synchronous header snapshot only. Length describes the declaration, delivery remains unknown.
    const headers = res.headers();
    const value = headers['content-range'];
    const range = typeof value === 'string' && /^bytes (?:(\d{1,10})-(\d{1,10})|\*)\/(\d{1,10}|\*)$/i.exec(value);
    row.contentRange = range && (range[1] || range[3] !== '*')
      ? range.slice(1).map(part => !part || part === '*' ? null : Number(part)) : null;
    const length = headers['content-length'];
    row.contentLength = typeof length === 'string' && /^\d{1,10}$/.test(length) ? Number(length) : null;
    const policy = headers['cache-control'];
    row.noStore = typeof policy === 'string' ? /(?:^|,)\s*no-store\s*(?:,|$)/i.test(policy) : null;
    const worker = res.fromServiceWorker?.();
    row.fromServiceWorker = typeof worker === 'boolean' ? worker : null;
    if (arm && local && row.audioDest === true && row.status === 200 && row.bytes === null && row.noStore &&
        headers['content-type'] === 'audio/wav' && !headers['content-range'] && !headers['content-encoding']) {
      audioCount++;
      firstAudio ??= { row, res };
    }
  }
  function finishedRequest(req) {
    const row = pending.get(req);
    if (row) row.finishedMs = elapsed();
  }
  function failedRequest(req) {
    const row = pending.get(req);
    if (row) row.failedMs = elapsed();
  }
  const listeners = Object.entries({ request, response, requestfinished: finishedRequest, requestfailed: failedRequest })
    .map(([event, fn]) => [event, value => {
      try { fn(value); } catch { unreadable++; }
    }]);
  for (const [event, fn] of listeners) {
    try { page.on(event, fn); } catch { unreadable++; }
  }
  return async (failed, wavStart) => {
    for (const [event, fn] of listeners) {
      try { page.off(event, fn); } catch { /* Keep cleaning up if the page closed. */ }
    }
    const media = await handle?.evaluate((stop, failure) => stop(failure), failed || !!arm).catch(() => null);
    await handle?.dispose().catch(() => {});
    if (mode) return { media, http, setupMs, unreadable, dropped, receipt: await wavReceipt(firstAudio, audioCount, authoredRate) };
    if (failed || arm) {
      let verified;
      const seek = failed && !!media?.phases?.seeking && media.events.at(-1)?.durationUs === 26_000_000;
      const capture = (arm === 'A' || (arm === 'B' && seek)) && local ? bytes => { verified = bytes; } : undefined;
      const comparison = arm ? { arm, failed, ...await wavReceipt(firstAudio, audioCount, authoredRate, capture) } : undefined;
      const diagnostic = { authoredRate, setupMs, media: media ?? null, http, dropped, unreadable, comparison };
      const spare = test.info().timeout - (performance.now() - wavStart);
      if (seek && capture) diagnostic.seekBudget = spare > 45_000;
      if (capture) {
        diagnostic.direct = null;
        if (verified && (!seek || diagnostic.seekBudget)) {
          const control = directWav(page, wav, authoredRate, verified, seek).catch(() => null);
          // Keep the original assertion failure even if the inspector or frame stops responding.
          diagnostic.direct = seek ? await Promise.race([control, new Promise(resolve =>
            AbortSignal.timeout(38_000).addEventListener('abort', () => resolve(null), { once: true }))]) : await control;
        }
      }
      // Reserve a byte for LF. Keep the final sample and the first transition of each phase.
      let line = JSON.stringify({ wav: diagnostic });
      while (Buffer.byteLength(line) > 8191) {
        if (media?.events.length > 1) {
          const index = media.events.findIndex(entry => entry.event === 'timeupdate');
          media.events.splice(index < 0 ? 0 : index, 1);
          media.dropped++;
        } else if (http.length) {
          http.shift();
          diagnostic.dropped++;
        } else return;
        line = JSON.stringify({ wav: diagnostic });
      }
      console.log(line);
      // Preserve the original failure and B evidence. C changes only how the full HTTP body is built.
      if (arm === 'B' && failed && seek && local && verified && comparison.fixed &&
          comparison.length === WAV_BYTES && diagnostic.direct?.sameBytes && diagnostic.direct.stable &&
          diagnostic.direct.fixed && test.info().timeout - (performance.now() - wavStart) > 30_000) {
        const c = await Promise.race([
          directWav(page, wav + '&wavControl=bytes', authoredRate, verified, true, true).catch(() => null),
          new Promise(resolve => AbortSignal.timeout(24_000).addEventListener('abort', () => resolve(null), { once: true })),
        ]);
        const budget = 8192 - Buffer.byteLength(line) - 2;
        const result = JSON.stringify({ wavC: { authoredRate, c } });
        const missing = JSON.stringify({ wavC: { authoredRate, c: null } });
        if (Buffer.byteLength(missing) <= budget) console.log(Buffer.byteLength(result) <= budget ? result : missing);
      }
      // A short ended snapshot after failure cannot establish when the duration changed.
      const last = media?.events.at(-1);
      if (failed && verified && last?.event === 'final' && last.ended && last.durationUs > 0 && last.durationUs < 100_000 &&
          media.phases.loadedmetadata && media.phases.playing && !media.phases.seeking && !media.phases['slow-tap']) {
        const order = authoredRate === 0.8 ? ['forward', 'omit'] : ['omit', 'forward'];
        const pair = [];
        for (const side of order)
          pair.push(await zeroWav(page.context().browser(), src, reveal, authoredRate, side).catch(() => null));
        const result = JSON.stringify({ wavZero: { authoredRate, order, pair } });
        if (Buffer.byteLength(line) + Buffer.byteLength(result) + 2 <= 8192) console.log(result);
        // F = fresh, W = prior native Blob play. N = event names, R = observer reads. No setter hook.
        const cells = ['FN', 'FR', 'WN', 'WR'];
        if (authoredRate === 0.9) cells.reverse();
        const rows = [];
        const budget = 8192 - Buffer.byteLength(line) - Buffer.byteLength(result) - 3;
        if (budget < 64) return comparison;
        for (const id of cells) {
          const cell = { warm: id[0] === 'W', bytes: verified };
          const mode = id[1] === 'R' ? 'reads' : 'names';
          const row = await zeroWav(page.context().browser(), src, reveal, authoredRate, mode, cell).catch(() => null);
          rows.push([id, row]);
        }
        const matrix = JSON.stringify({ wavContext: { authoredRate, rows } });
        console.log(Buffer.byteLength(matrix) <= budget ? matrix : JSON.stringify({ wavContext: { authoredRate, rows: null } }));
      }
      return comparison;
    }
  };
}

for (const { id: originalId, hash, rate } of WAV_LESSONS) {
  test(`plays and seeks in a large WAV with authored rate ${rate}`, async ({ page, context }) => {
    const wavStart = performance.now();
    const { name, metadata } = test.info().project;
    const arm = name === 'iphone-13-wav-fixed' && metadata?.wavArm === 'B' ? 'B'
      : name === 'iphone-13' && metadata?.wavArm === 'A' ? 'A' : undefined;
    const id = arm === 'B' ? FRAMED_WAV_LESSONS.find(row => row.hash === hash).id : originalId;
    await page.goto('/');
    await page.getByRole('button', { name: /Người học thử/ }).tap();
    await deskReady(page);
    const settingsUrl = '/api/learners/me/settings';
    const { settings } = await (await context.request.get(settingsUrl)).json();
    const reset = await context.request.patch(settingsUrl, {
      headers: { origin: new URL(page.url()).origin },
      data: { preferences: { ...settings.preferences, listeningVoice: 'f', replaceAudioWithText: false } },
    });
    expect(reset.status(), await reset.text()).toBe(200);
    await page.goto('/?bai2=' + id);
    const url = '/api/lessons/' + id;
    const src = source(hash, id);
    const readLesson = async () => (await (await context.request.get(url)).json()).lesson;
    const { audio } = (await readLesson()).items[0];
    expect(audio).toEqual({ lang: 'de-DE', rate, maxPlays: 2, transcript: 'after_answer',
      durationMs: WAV_SECONDS * 1000, src: { f: src, m: source(VOICE_HASHES.m, id) }, bakedRate: { f: true } });

    const range = value => context.request.get(src, { headers: { Range: value } });
    const probe = await range('bytes=0-1');
    expect(probe.status()).toBe(206);
    expect(probe.headers()).toMatchObject({
      'content-type': 'audio/wav', 'content-range': `bytes 0-1/${WAV_BYTES}`,
    });
    expect(await probe.body()).toEqual(Buffer.from('RI'));
    const beyondMiB = 1024 * 1024;
    const tail = await range(`bytes=${beyondMiB}-${beyondMiB + 1}`);
    expect(tail.status()).toBe(206);
    expect(tail.headers()['content-range']).toBe(`bytes ${beyondMiB}-${beyondMiB + 1}/${WAV_BYTES}`);
    expect(await tail.body()).toHaveLength(2);
    const outside = await range(`bytes=${WAV_BYTES}-`);
    expect(outside.status()).toBe(416);
    expect(outside.headers()['content-range']).toBe(`bytes */${WAV_BYTES}`);
    expect(await outside.body()).toHaveLength(0);

    const stop = (rate === 0.8 || rate === 0.9) && (name === 'iphone-13' || arm === 'B') && context.browser()?.browserType().name() === 'webkit'
      ? await observeWav(page, src, url + '/items/i1/reveal', rate, arm).catch(() => null) : null;
    let comparison;
    let complete = false;
    try {
      const prefix = page.waitForResponse(response => response.url().endsWith(src) &&
        response.request().headers().range === 'bytes=0-65535', { timeout: 10_000 });
      await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();
      const prefetched = await prefix;
      expect(prefetched.status()).toBe(206);
      expect(prefetched.headers()['content-range']).toBe(`bytes 0-65535/${WAV_BYTES}`);

      const article = page.locator('article.lesson-item:visible');
      const media = article.locator('audio');
      await expect(media).toHaveAttribute('src', src);
      const playing = article.getByText('Đang phát', { exact: true });
      await article.getByRole('button', { name: 'Phát âm thanh', exact: true }).tap();
      await expect(playing).toBeVisible();
      expect(await media.evaluate(node => [node.duration, node.playbackRate, node.preservesPitch])).toEqual([WAV_SECONDS, 1, true]);
      // At 24 kHz mono PCM, 23 seconds is beyond the first MiB. Require native
      // decoding and time advancement at the new position.
      await media.evaluate(node => { node.currentTime = 23; });
      await expect.poll(() => media.evaluate(node => !node.seeking && node.currentTime > 23.1)).toBe(true);
      await article.getByRole('button', { name: 'Tạm dừng', exact: true }).tap();
      await expect(playing).toHaveCount(0);

      const slow = article.getByRole('button', { name: 'Nghe chậm', exact: true });
      await slow.tap();
      await expect(slow).toHaveAttribute('aria-pressed', 'true');
      // The disabled play button during the assistance save is not a request for another gesture.
      const resume = article.getByRole('button', { name: /^(Phát âm thanh|Nghe tiếp)$/ })
        .and(article.locator('button:enabled'));
      await expect(playing.or(resume)).toBeVisible();
      if (await resume.isVisible()) await resume.tap();
      await expect(playing).toBeVisible();
      expect(await media.evaluate(node => [node.playbackRate, node.preservesPitch, node.paused])).toEqual([0.8, true, false]);
      await expect.poll(() => media.evaluate(node => node.currentTime)).toBeGreaterThan(0.1);
      expect((await readLesson()).listen_log).toEqual({});
      complete = true;
    } finally {
      if (stop) comparison = await stop(!complete, wavStart).catch(() => {});
    }
    // A playback failure keeps its original exception and location.
    if (name === 'iphone-13-wav-fixed') {
      expect(comparison).toMatchObject({ arm: 'B', failed: false, fixed: true, length: WAV_BYTES,
        bodyBytes: WAV_BYTES, riff: true, matches: true });
    }
  });
}

test('dictation gives a hint in the summary and shows the fix only after a retry', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Người học thử/ }).tap();
  await deskReady(page);
  await page.goto('/?bai2=' + DICTATION_RETRY_LESSON);
  await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();
  const article = page.locator('article.lesson-item:visible');
  const media = article.locator('audio');
  await media.evaluate(simulatePlayer);
  await article.getByRole('button', { name: 'Phát âm thanh', exact: true }).tap();
  await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();
  await media.dispatchEvent('ended');
  await expect(article.getByText('Còn 1 lượt nghe')).toBeVisible();
  const submit = async answer => {
    await article.getByRole('textbox', { name: 'Bài làm của bạn' }).fill(answer);
    const summary = await openLessonSummary(page);
    const saved = page.waitForResponse(response => response.url().endsWith(DICTATION_RETRY_LESSON + '/submissions') &&
      response.request().method() === 'POST' && response.ok());
    await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
    return { summary, attempt: (await (await saved).json()).submission.attempts[0] };
  };
  const first = await submit('Guten Abend.');
  expect(first.attempt.correction).toBeNull();
  await expect(first.summary.getByText(/chỗ nghe chưa đúng/)).toBeVisible();
  await expect(first.summary.getByText(/morgen/i)).toHaveCount(0);
  await first.summary.getByRole('button', { name: /^Câu 1 ·/ }).tap();
  const feedback = article.getByRole('region', { name: 'Lời phê', exact: true });
  await article.getByText('Chi tiết lời phê', { exact: true }).tap();
  await expect(feedback).toBeVisible();
  await expect(feedback).not.toContainText(/morgen/i);
  const retry = await submit('Guten Tag.');
  await expect(retry.summary.getByText(/tag → morgen/i)).toBeVisible();
  expect(retry.attempt.correction).toBeTruthy();
  await retry.summary.getByRole('button', { name: /^Câu 1 ·/ }).tap();
  // The worksheet is retained while the summary turns back to it.
  await expect(article).toBeVisible();
  const toggle = article.getByText('Chi tiết lời phê', { exact: true });
  if (!(await toggle.evaluate(summary => summary.closest('details').open))) await toggle.tap();
  await expect(feedback).toContainText(/tag → morgen/i);
});

test('a learner can save their own voice and settings without age classification', async ({ page, context }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Ếch thử/ }).tap();
  await deskReady(page);
  const request = context.request;
  const headers = { origin: new URL(page.url()).origin };
  const settings = '/api/learners/me/settings';
  const voice = '/api/learners/me/voice';
  const before = (await (await request.get(settings)).json()).settings;
  expect(before).not.toHaveProperty('role');
  expect((await request.post(voice, { headers, data: { voice: 'm' } })).ok()).toBe(true);
  expect((await request.post(voice, { headers, data: { voice: 'f', replaceAudioWithText: true } })).status()).toBe(400);
  expect((await request.post('/api/learners/demo-adult/voice', { headers, data: { voice: 'm' } })).status()).toBe(404);
  const expected = { ...before, preferences: { ...before.preferences, listeningVoice: 'm' } };
  const readSettings = async () => (await (await request.get(settings)).json()).settings;
  const saved = await request.patch(settings, { headers, data: { dailyTargetMinutes: 50 } });
  expect(saved.status(), await saved.text()).toBe(200);
  expect(await readSettings()).toEqual({ ...expected, dailyTargetMinutes: 50 });
});

test.describe('giữ yêu cầu hỗ trợ nghe', () => {
  // Route must hold the request before it reaches the server.
  test.use({ serviceWorkers: 'block' });
for (const { id, mode, level } of ASSISTED_LESSONS) {
  test(`saves ${level} listening support before ${mode} submission`, async ({ page, context }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Người học thử/ }).tap();
    await deskReady(page);
    await page.goto('/?bai2=' + id);
    await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();
    const article = page.locator('article.lesson-item:visible');
    const media = article.locator('audio');
    // Hold playback open so the submission provably precedes the assisted replay's end.
    await media.evaluate(simulatePlayer);
    await article.getByRole('button', { name: 'Phát âm thanh', exact: true }).tap();
    await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();
    await media.dispatchEvent('ended');
    await expect(article.getByText(level === 'slow' ? 'Còn 1 lượt nghe' : 'Đã hết lượt nghe', { exact: true })).toBeVisible();
    await article.getByRole('textbox', { name: 'Bài làm của bạn' }).fill(TRANSCRIPT);

    const url = '/api/lessons/' + id;
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const reveal = page.waitForRequest(request => new URL(request.url()).pathname === url + '/items/i1/reveal');
    await page.route('**' + url + '/items/i1/reveal', async route => {
      await held;
      await route.continue();
    });
    const replay = article.getByRole('button', { name: level === 'slow' ? 'Nghe chậm' : 'Nghe thêm (tính là gợi ý)', exact: true });
    await replay.tap();
    try {
      expect((await reveal).postDataJSON()).toEqual({ level });
      await expect(article.getByText('Đang ghi lượt nghe…', { exact: true })).toBeVisible();
      await expect(article.getByText('Đang phát', { exact: true })).toHaveCount(0);
    } finally {
      release();
    }
    await expect(article.getByText('Đang phát', { exact: true })).toBeVisible();

    const summary = await openLessonSummary(page);
    const saved = page.waitForResponse(response => response.url().endsWith(url + '/submissions') && response.request().method() === 'POST');
    await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
    const response = await saved;
    const result = await response.json();
    expect(response.status(), result.error).toBe(200);
    expect(result.submission.attempts).toEqual([expect.objectContaining({ item_id: 'i1', support: 'hint1' })]);
    const { lesson } = await (await context.request.get(url)).json();
    expect(lesson.listen_log).toEqual({ i1: 1 });
  });
}
});

test('Bột keeps listening controls reachable and blocks reader shortcuts behind its sheet', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: /Người học thử/ }).click();
  await deskReady(page);
  await page.goto('/?bai2=' + HELP_PANEL_LISTENING_LESSON.id);
  await page.getByRole('button', { name: 'Bắt đầu bài' }).click();
  const question = page.locator('.lesson-flow-window-page[data-active]');
  const slow = question.getByRole('button', { name: 'Nghe chậm', exact: true });
  await expect(slow).toHaveAccessibleDescription('Nghe chậm tính là dùng gợi ý.');
  const bot = page.getByRole('button', { name: 'Bột', exact: true });
  const calls = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/(?:plays|reveal)$/.test(new URL(request.url()).pathname)) calls.push(request.url());
  });
  await bot.click();
  await expect(page.getByRole('dialog').getByRole('heading', { name: 'Bột · Câu 1' })).toBeFocused();
  await page.keyboard.press('r');
  await page.keyboard.press('Space');
  expect(calls).toEqual([]);
  await page.keyboard.press('Escape');
  await expect(bot).toBeFocused();
  await expect(question.getByRole('button', { name: 'Giọng nữ' })).toBeEnabled();
  await expect(question.getByRole('button', { name: 'Giọng nam' })).toBeEnabled();
  await expect(slow).toBeEnabled();

  // The widescreen help panel leaves the visible listening controls usable.
  await page.setViewportSize({ width: 900, height: 600 });
  const audio = question.locator('audio');
  await audio.evaluate(simulatePlayer, 'sidePanelPlayCalls');
  await bot.click();
  const panel = page.getByRole('dialog', { name: /^Bột/ });
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(node => node.matches(':modal'))).toBe(false);
  await page.keyboard.press('r');
  await page.keyboard.press('Space');
  expect(await page.evaluate(() => window.sidePanelPlayCalls)).toBe(0);
  await question.getByRole('button', { name: 'Phát âm thanh', exact: true }).click();
  await expect(question.getByText('Đang phát', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.sidePanelPlayCalls)).toBe(1);
  expect(calls).toEqual([]);
});

test.describe('listening shortcuts only affect visible work', () => {
  test.use({ serviceWorkers: 'block' });

  for (const { id, level } of KEYBOARD_LISTENING_LESSONS) {
    const exhausted = level === 'extra';
    test(`Space and R ignore Materials and modal with ${exhausted ? 'exhausted' : 'remaining'} plays`, async ({ page }) => {
      await page.route(/https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
      await page.goto('/');
      await page.getByRole('button', { name: /Người học thử/ }).tap();
      await deskReady(page);
      await page.goto('/?bai2=' + id);
      await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();

      const items = page.locator('article.lesson-item:visible');
      const audio = items.locator('audio');
      const heading = items.getByRole('heading', { level: 2 }).first();
      const answer = items.getByRole('textbox', { name: 'Bài làm của bạn' });
      const remaining = exhausted ? 'Đã hết lượt nghe' : 'Còn 2 lượt nghe';
      await audio.evaluate(simulatePlayer, 'shortcutPlayCalls');
      if (exhausted) {
        await items.getByRole('button', { name: 'Phát âm thanh', exact: true }).tap();
        await expect(items.getByText('Đang phát', { exact: true })).toBeVisible();
        await audio.dispatchEvent('ended');
      }
      await expect(items.getByText(remaining, { exact: true })).toBeVisible();
      if (!exhausted) await expect(heading).toBeFocused();
      await answer.fill(TRANSCRIPT);
      await answer.focus();
      await expect(answer).toBeFocused();

      const api = '/api/lessons/' + id;
      const writes = [];
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname;
        if (request.method() === 'POST' && pathname.startsWith(api + '/items/i1/') && /\/(?:plays|reveal)$/.test(pathname)) {
          writes.push([pathname.split('/').at(-1), request.postDataJSON()]);
        }
      });
      const dock = page.getByRole('navigation', { name: 'Điều hướng bài học' });
      const plays = () => page.evaluate(() => window.shortcutPlayCalls);
      const initialPlays = exhausted ? 1 : 0;
      const pressBoth = async () => {
        await page.keyboard.press('Space');
        await page.keyboard.press('r');
        expect(await plays()).toBe(initialPlays);
        expect(writes).toEqual([]);
      };

      await dock.getByRole('button', { name: 'Tài liệu', exact: true }).tap();
      await expect(page.getByRole('heading', { name: 'Tài liệu', exact: true })).toBeFocused();
      await expect(items).toHaveCount(0);
      await pressBoth();
      await dock.getByRole('button', { name: 'Bài làm', exact: true }).tap();
      await expect(answer).toBeFocused();
      await expect(answer).toHaveValue(TRANSCRIPT);
      await expect(items.getByText(remaining, { exact: true })).toBeVisible();

      // PaperDialog is a role=dialog overlay rather than a native dialog.
      await page.getByRole('button', { name: 'Đổi người', exact: true }).tap();
      await page.getByRole('button', { name: 'Mục tiêu học', exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: 'Mục tiêu học', exact: true });
      await dialog.focus();
      await expect(dialog).toBeFocused();
      await pressBoth();
      await dialog.evaluate(element => element.blur());
      await expect(dialog).not.toBeFocused();
      await pressBoth();
      await dialog.getByRole('button', { name: 'Đóng', exact: true }).tap();

      if (exhausted) {
        const revealPath = api + '/items/i1/reveal';
        let release;
        const held = new Promise(resolve => { release = resolve; });
        await page.route('**' + revealPath, async route => {
          await held;
          await route.continue();
        });
        const sent = page.waitForRequest(request => request.url().endsWith(revealPath));
        const confirmed = page.waitForResponse(response => response.url().endsWith(revealPath));
        await heading.focus();
        try {
          await page.keyboard.press('Space');
          expect((await sent).postDataJSON()).toEqual({ level: 'extra' });
          await dock.getByRole('button', { name: 'Tài liệu', exact: true }).tap();
          await expect(items).toHaveCount(0);
        } finally {
          release();
        }
        expect((await confirmed).status()).toBe(200);
        // Wait for the hidden player to consume the response before reopening.
        await expect(page.locator('[data-reader-paper][hidden]').getByRole('button', {
          name: 'Phát âm thanh', exact: true, includeHidden: true,
        })).toHaveCount(1);
        expect(await plays()).toBe(initialPlays);
        await dock.getByRole('button', { name: 'Bài làm', exact: true }).tap();
        await expect(answer).toHaveValue(TRANSCRIPT);
      }

      // Both shortcuts work again on the exposed exercise.
      await heading.focus();
      await page.keyboard.press('Space');
      await expect(items.getByText('Đang phát', { exact: true })).toBeVisible();
      await expect.poll(plays).toBe(initialPlays + 1);
      await page.keyboard.press('r');
      await expect.poll(plays).toBe(initialPlays + 2);
      expect(writes).toEqual(exhausted ? [['reveal', { level: 'extra' }]] : []);

      const summary = await openLessonSummary(page);
      const saved = page.waitForResponse(response => response.url().endsWith(api + '/submissions') && response.request().method() === 'POST');
      await summary.getByRole('button', { name: /^Nộp bài(?: · còn \d+ câu trống)?$/ }).tap();
      const response = await saved;
      expect(response.status()).toBe(200);
      const result = await response.json();
      expect(result.submission.attempts).toEqual([expect.objectContaining({ item_id: 'i1', support: exhausted ? 'hint1' : 'none' })]);
    });
  }
});

test.describe('transcript request lifecycle', () => {
  test.use({ serviceWorkers: 'block' });

  test('only Mở xem initiates a transcript request across Materials switches', async ({ page }) => {
    await page.route(/https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
    await page.goto('/');
    await page.getByRole('button', { name: /Người học thử/ }).tap();
    await deskReady(page);
    const id = TRANSCRIPT_LIFECYCLE_LESSON;
    await page.goto('/?bai2=' + id);
    await page.getByRole('button', { name: 'Bắt đầu bài' }).tap();

    const api = '/api/lessons/' + id;
    const revealPath = api + '/items/i1/reveal';
    const writes = [];
    let releaseRetry;
    const heldRetry = new Promise(resolve => { releaseRetry = resolve; });
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path.startsWith(api + '/') && /\/(?:reveal|plays|submissions)$/.test(path)) {
        writes.push({ path, data: request.postDataJSON() });
      }
    });
    let requests = 0;
    await page.route('**' + revealPath, async route => {
      const number = ++requests;
      if (number === 1) return route.fulfill({ status: 503, json: { error: 'Synthetic rejection before support write' } });
      if (number === 2) await heldRetry;
      return route.continue();
    });

    const item = page.locator('article.lesson-item:visible');
    const dock = page.getByRole('navigation', { name: 'Điều hướng bài học' });
    const materials = dock.getByRole('button', { name: 'Tài liệu', exact: true });
    const work = dock.getByRole('button', { name: 'Bài làm', exact: true });
    const open = item.getByRole('button', { name: 'Lời thoại', exact: true });
    const confirm = item.getByRole('button', { name: 'Mở xem', exact: true });
    const error = item.getByText('Lời thoại chưa sẵn sàng.', { exact: true });
    const pending = item.getByText('Đang tải lời thoại…', { exact: true });
    const text = item.getByText(TRANSCRIPT, { exact: true });
    const transcriptWrite = { path: revealPath, data: { level: 'transcript' } };
    const feedback = async () => {
      const response = await page.request.get(api + '/feedback');
      expect(response.status()).toBe(200);
      return (await response.json()).submissions;
    };
    const switchToMaterials = async () => {
      await materials.tap();
      await expect(page.getByRole('heading', { name: 'Tài liệu', exact: true })).toBeFocused();
      await expect(item).toHaveCount(0);
    };
    const returnToWork = async () => {
      await work.tap();
      await expect(item).toBeVisible();
      // Let the committed view run its effects before checking for hidden writes.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };

    const gradesBefore = await feedback();
    await open.tap();
    expect(writes).toEqual([]);
    const rejected = page.waitForResponse(response => response.url().endsWith(revealPath));
    await confirm.tap();
    expect((await rejected).status()).toBe(503);
    await expect(error).toBeVisible();
    await switchToMaterials();
    await returnToWork();
    await expect(error).toBeVisible();
    await expect(text).toHaveCount(0);
    expect(writes).toEqual([transcriptWrite]);

    try {
      await open.tap();
      expect(writes).toEqual([transcriptWrite]);
      await confirm.tap();
      await expect(pending).toBeVisible();
      await expect.poll(() => requests).toBe(2);
      await switchToMaterials();
      await returnToWork();
      await expect(pending).toBeVisible();
      expect(writes).toEqual([transcriptWrite, transcriptWrite]);
      await page.waitForFunction(() => !document.documentElement.dataset.lessonTurn);
      await dock.getByRole('button', { name: 'Tổng kết', exact: true }).tap();
      await expect(dock.getByRole('button', { name: 'Tổng kết', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('[data-reader-paper] [inert]').getByText('Đang tải lời thoại…', { exact: true })).toBeAttached();
      await page.waitForFunction(() => !document.documentElement.dataset.lessonTurn);
      await returnToWork();
      await expect(pending).toBeVisible();
      expect(writes).toEqual([transcriptWrite, transcriptWrite]);
      await page.waitForFunction(() => !document.documentElement.dataset.lessonTurn);
      await switchToMaterials();
      const saved = page.waitForResponse(response => response.url().endsWith(revealPath));
      releaseRetry();
      const response = await saved;
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ transcript: TRANSCRIPT, support: 'hint2' });
      await expect(page.locator('[data-reader-paper][hidden] p[lang="de-DE"]')).toHaveText(TRANSCRIPT);
      await returnToWork();
      await expect(text).toBeVisible();
    } finally {
      releaseRetry();
    }
    await switchToMaterials();
    await returnToWork();
    await expect(text).toBeVisible();
    expect(writes).toEqual([transcriptWrite, transcriptWrite]);
    expect(await feedback()).toEqual(gradesBefore);

    // An intentional submission still uses exactly the server-confirmed assistance.
    await item.getByRole('textbox', { name: 'Bài làm của bạn' }).fill(TRANSCRIPT);
    const summary = await openLessonSummary(page);
    const submitted = page.waitForResponse(response => response.url().endsWith(api + '/submissions') &&
      response.request().method() === 'POST');
    await summary.getByRole('button', { name: /^Nộp bài/ }).tap();
    const response = await submitted;
    expect(response.status()).toBe(200);
    expect((await response.json()).submission.attempts).toEqual([
      expect.objectContaining({ item_id: 'i1', support: 'hint2', result: 'correct' }),
    ]);
    const graded = await feedback();
    await switchToMaterials();
    await dock.getByRole('button', { name: 'Tổng kết', exact: true }).tap();
    await expect(summary).toBeVisible();
    expect(await feedback()).toEqual(graded);
    expect(writes.filter(write => write.path === revealPath)).toEqual([transcriptWrite, transcriptWrite]);
    expect(writes.map(write => write.path)).toEqual([revealPath, revealPath, api + '/submissions']);
  });
});
