import { createHash } from "node:crypto";
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const callId = 'sp_11111111111111111111';
const assignmentId = 'la_99999999999999999999';
const manifest = JSON.parse(
  readFileSync('dist/client/.vite/manifest.json', 'utf8'),
);
const scene = '/' + manifest['app/hub/monthly-bot-scene.js'].file;
const caption = 'Wir treffen uns am Donnerstag.';
const landmarks = JSON.parse(
  readFileSync('app/hub/monthly-bot-landmarks.json', 'utf8'),
);
const months = Array.from({ length: 12 }, (_, i) =>
  String(i + 1).padStart(2, '0'),
);

const originalPortraitHashes = [
  "1671dd8391daec51e4f0210fc54a8fc30608a265d12d16a270a1e0177b066831",
  "4a16f9715c64bb7fb4c9fc76386185ee57cd7b2fb15de013c67f247d0f3fd6ad",
  "1f2f8614051392c5d4f546d72390c994170350dfe83f4d32d77f32fb88c012be",
  "13489b485563285bf2f3c250cd2ff2808b6a364bc3b4e0eb6659270328ddffaa",
  "66786d03f9b42683b03a4a1f20fa1b49b79b1c3abe7f158cc24b6d0e04e09966",
  "b955ef08e8fd94c5387ffb524d0548e98d9696af62274df5baf3df45e9db53bc",
  "fe6fee839f46424356313243644177f2e7a7107edaa0f2fa73425242e705bac4",
  "9a4b47305cc7647efb680d8f3e8e7d1b547638706ae974fb48b034c33d98d636",
  "d8c06ffe9cf05166750fabf9bca63d6a6cb82c77b077e8bdae9bbc1979ef3342",
  "329cc487aa4e90b0b4ca98ead7d8c0efcc3ac23e98672fea065fc03c8d49ab43",
  "e7996a444f754efd236085f8044416196fb5df92cd43b700a0e1f1c1f1f549b4",
  "85f717f61a6e1406cdc7a92b5426ebf672803c65ecdb8a7356c8bde22d54f837"
];

for (const mode of [
  'sprite',
  'context loss',
  'no WebGL',
  'load failure',
  'reduced motion',
  'all Berlin months',
]) {
  test(`Monthly portrait in Nói · ${mode}`, async ({
    page,
    baseURL,
    browserName,
  }) => {
    const external = [];
    const requests = [];
    const errors = [];
    let sceneLoads = 0;
    let startedAt = Date.UTC(2026, 11, 8);
    const portraits = new Set();
    let releaseScene;
    const sceneGate = new Promise((resolve) => {
      releaseScene = resolve;
    });
    page.on('pageerror', (error) => errors.push(error.message));
    if (mode === 'reduced motion')
      await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'fonts.googleapis.com')
        return route.fulfill({ contentType: 'text/css', body: '' });
      if (url.origin !== baseURL) {
        external.push(url.origin);
        return route.abort();
      }
      if (/^\/speaking\/months\/m\d{2}\.webp$/.test(url.pathname))
        portraits.add(url.pathname);
      if (url.pathname === '/api/ambient') return route.fulfill({ json: {} });
      if (url.pathname === scene) {
        sceneLoads++;
        if (mode === 'load failure') return route.abort();
        if (mode === 'sprite') await sceneGate;
      }
      if (!url.pathname.startsWith('/api/speaking/calls'))
        return route.continue();
      if (url.pathname.endsWith('/pending'))
        return route.fulfill({ json: { pending: false } });
      const command = route.request().postDataJSON();
      requests.push(command);
      const core = {
        id: callId,
        phase: 'closed',
        generation: 1,
        startedAt,
        deadlineAt: startedAt + 300_000,
        serverNow: startedAt,
      };
      if (url.pathname === '/api/speaking/calls')
        return route.fulfill({
          json: { ...core, phase: 'active', answer: 'synthetic-sdp' },
        });
      if (command.action === 'captions')
        return route.fulfill({
          json: {
            accepted: true,
            captions: [
              {
                who: 'bot',
                id: 'synthetic-caption',
                at: 100,
                end: 500,
                text: caption,
              },
            ],
          },
        });
      return route.fulfill({ json: { ...core, accepted: true } });
    });
    await page.addInitScript((disableWebGL) => {
      window.spriteStats = {
        frames: 0,
        programsDeleted: 0,
        analysers: 0,
        sources: 0,
        jawUniform: 0,
        peakBlink: 0,
        sway: 0,
        anchors: {},
        texture: '',
      };
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (this.classList.contains('speaking-avatar') && type === 'webgl') {
          if (disableWebGL) return null;
          const gl = getContext.call(this, type, ...args);
          if (!gl) return gl;
          window.faceContext = gl;
          const draw = gl.drawArrays.bind(gl);
          gl.drawArrays = (...args) => {
            window.spriteStats.frames++;
            return draw(...args);
          };
          const uniform = gl.uniform4f.bind(gl);
          gl.uniform4f = (location, x, ...args) => {
            window.spriteStats.jawUniform = x;
            window.spriteStats.peakBlink = Math.max(
              window.spriteStats.peakBlink,
              args[0],
            );
            return uniform(location, x, ...args);
          };
          const names = new Map();
          const uniformLocation = gl.getUniformLocation.bind(gl);
          gl.getUniformLocation = (program, name) => {
            const location = uniformLocation(program, name);
            names.set(location, name);
            return location;
          };
          const shift = gl.uniform2f.bind(gl);
          gl.uniform2f = (location, x, y) => {
            const name = names.get(location);
            if (name === 'shift') window.spriteStats.sway = x;
            else window.spriteStats.anchors[name] = [x, y];
            return shift(location, x, y);
          };
          const upload = gl.texImage2D.bind(gl);
          gl.texImage2D = (...args) => {
            window.spriteStats.texture = new URL(args.at(-1).src).pathname;
            return upload(...args);
          };
          const deleteProgram = gl.deleteProgram.bind(gl);
          gl.deleteProgram = (program) => {
            window.spriteStats.programsDeleted++;
            deleteProgram(program);
          };
          return gl;
        }
        return getContext.call(this, type, ...args);
      };
      const mic = {
        enabled: true,
        stopped: false,
        stop() {
          this.stopped = true;
        },
      };
      window.fakeMic = mic;
      Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          getUserMedia: async () => ({
            getTracks: () => [mic],
            getAudioTracks: () => [mic],
          }),
        },
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
        get: () => window.audioStart === undefined,
      });
      Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', {
        get: () => {
          return window.audioStart === undefined
            ? 0
            : (performance.now() - window.audioStart) / 1000;
        },
      });
      HTMLMediaElement.prototype.play = async () => {
        if (!window.allowPlayback)
          throw new DOMException('Synthetic autoplay block', 'NotAllowedError');
        window.audioStart = performance.now();
      };
      HTMLMediaElement.prototype.pause = () => {
        window.audioStart = undefined;
      };
      window.AudioContext = class {
        state = 'running';
        createAnalyser() {
          window.spriteStats.analysers++;
          return {
            fftSize: 512,
            getByteTimeDomainData(samples) {
              samples.fill(window.remoteLoud ? 166 : 128);
            },
          };
        }
        createMediaStreamSource() {
          window.spriteStats.sources++;
          return { connect() {} };
        }
        async resume() {}
        async close() {}
      };
      window.RTCPeerConnection = class {
        constructor() {
          window.fakePeer = this;
        }
        iceGatheringState = 'complete';
        createDataChannel() {
          return {};
        }
        addTrack() {}
        async createOffer() {
          return {
            type: 'offer',
            sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n',
          };
        }
        async setLocalDescription(description) {
          this.localDescription = description;
        }
        async setRemoteDescription() {
          this.ontrack?.({track:{kind:'audio'},streams:[new MediaStream()]});
          this.connectionState='connected';
          this.onconnectionstatechange?.();
        }
        close() {}
      };
    }, mode === 'no WebGL');

    const avatar = page.locator('.speaking-avatar');
    const portrait = page.locator('.speaking-portrait');
    const stats = () => page.evaluate(() => window.spriteStats);
    await page.goto('/');
    await page.getByRole('button', { name: 'Người học thử' }).tap();
    await expect(
      page.getByRole('region', { name: 'Bài tiếp theo' }),
    ).toBeVisible();
    expect(sceneLoads).toBe(0);
    async function startCall(month) {
      portraits.clear();
      await page.goto('/?noi=' + assignmentId);
      const start = page.getByRole('button', { name: 'Bắt đầu gọi' });
      await page.getByRole('checkbox').check();
      await expect(start).toBeEnabled();
      await expect(avatar).toHaveCount(0);
      expect(portraits.size).toBe(0);
      await start.tap();
      await expect(page.getByRole('dialog', { name: 'Bột' })).toBeVisible();
      await expect(portrait).toHaveCSS(
        'background-image',
        new RegExp(`m${month}\\.webp`),
      );
      await expect(
        page.getByRole('status').filter({ hasText: 'Đang nghe' }),
      ).toBeVisible();
    }

    expect(sceneLoads).toBe(0);
    if (mode === 'all Berlin months') {
      expect(Object.keys(landmarks).sort()).toEqual(months);
      expect(months.map(month => createHash('sha256').update(readFileSync('public/speaking/months/m'+month+'.webp')).digest('hex'))).toEqual(originalPortraitHashes);
      for (const month of months) {
        // The January call starts at 00:00 Berlin on New Year's Day, still December in UTC.
        startedAt =
          month === '01'
            ? Date.UTC(2026, 11, 31, 23)
            : Date.UTC(2027, Number(month) - 1, 8);
        if (month === '01')
          await page.clock.setFixedTime(new Date(startedAt - 1000));
        await startCall(month);
        const texture = `/speaking/months/m${month}.webp`;
        const [lx, ly, rx, ry, mx, my] = landmarks[month];
        await expect(avatar).toHaveAttribute('data-ready', 'true');
        expect(await stats()).toMatchObject({
          texture,
          anchors: { le: [lx, ly], re: [rx, ry], lips: [mx, my] },
        });
        expect([...portraits]).toEqual([texture]);
        if (month === '01') {
          await page.clock.setFixedTime(new Date(Date.UTC(2027, 0, 31, 23)));
          await expect(avatar).toHaveAttribute('data-ready', 'true');
          expect((await stats()).texture).toBe(texture);
        }
        if (
          process.env.BOT_SPRITE_PROOF &&
          browserName === 'webkit'
        )
          await page.screenshot({
            path: join(
              process.env.BOT_SPRITE_PROOF,
              `bot-m${month}-webkit.png`,
            ),
          });
        await page.getByRole('button', { name: 'Kết thúc', exact: true }).tap();
        await expect(avatar).toHaveCount(0);
        await expect(
          page.getByRole('group', { name: 'Bạn nghe được lịch nào?' }),
        ).toBeVisible();
      }
      expect(external).toEqual([]);
      expect(errors).toEqual([]);
      return;
    }
    await startCall('12');

    if (mode === 'sprite') {
      await expect.poll(() => sceneLoads).toBe(1);
      await expect(avatar).toHaveCSS('opacity', '0');
      await expect
        .poll(() => [...portraits])
        .toEqual(['/speaking/months/m12.webp']);
      releaseScene();
      await expect(avatar).toHaveAttribute('data-ready', 'true');
      await expect.poll(async () => (await stats()).sway).toBeGreaterThan(1);
      await expect
        .poll(async () => (await stats()).peakBlink)
        .toBeGreaterThan(0.5);
      expect(await stats()).toMatchObject({
        jawUniform: expect.closeTo(0.48, 3),
      });

      // Loud samples alone cannot animate the sprite while playback is blocked.
      await page.evaluate(() => {
        window.remoteLoud = true;
      });
      const speaker = page.getByRole('button', { name: 'Bật âm thanh' });
      await expect(speaker).toBeVisible();
      await page.getByRole('button', { name: 'Tắt mic' }).tap();
      expect(await page.evaluate(() => window.fakeMic.enabled)).toBe(false);
      expect(await stats()).toMatchObject({
        analysers: 1,
        sources: 1,
        jawUniform: expect.closeTo(0.48, 3),
      });
      await page.evaluate(() => {
        window.allowPlayback = true;
      });
      await speaker.tap();
      await expect(speaker).toHaveCount(0);
      await expect(
        page.getByText('Bột đang nói', { exact: true }),
      ).toBeVisible();
      await expect
        .poll(async () => (await stats()).jawUniform)
        .toBeLessThan(0.2);
      if (process.env.BOT_SPRITE_PROOF && browserName === 'webkit')
        await page.screenshot({
          path: join(
            process.env.BOT_SPRITE_PROOF,
            'bot-sprite-webkit-active.png',
          ),
        });

      await page.evaluate(() => {
        window.remoteLoud = false;
      });
      await expect(page.getByText('Mic đang tắt', { exact: true })).toBeVisible();
      await expect
        .poll(async () => (await stats()).jawUniform)
        .toBeCloseTo(0.48, 3);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(avatar).toHaveCSS('opacity', '0');
      const paused = (await stats()).frames;
      await page.waitForTimeout(150);
      expect((await stats()).frames).toBe(paused);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await expect(avatar).toHaveAttribute('data-ready', 'true');
      expect((await stats()).frames).toBeGreaterThan(paused);
    } else if (mode === 'context loss') {
      await expect(avatar).toHaveAttribute('data-ready', 'true');
      await page.evaluate(() => {
        const loss = window.faceContext.getExtension('WEBGL_lose_context');
        if (!loss) throw Error('WEBGL_lose_context unavailable');
        loss.loseContext();
      });
      await expect(avatar).toHaveCSS('opacity', '0');
      await expect.poll(async () => (await stats()).programsDeleted).toBe(1);
    } else {
      if (mode === 'reduced motion') expect(sceneLoads).toBe(0);
      else await expect.poll(() => sceneLoads).toBe(1);
      await expect(avatar).toHaveCSS('opacity', '0');
      expect((await stats()).frames).toBe(0);
    }

    await page.getByRole('button', { name: 'Phụ đề', exact: true }).tap();
    await expect(page.getByText(caption)).toBeVisible();
    await page.getByRole('button', { name: 'Kết thúc', exact: true }).tap();
    await expect(
      page.getByRole('group', { name: 'Bạn nghe được lịch nào?' }),
    ).toBeVisible();
    await expect(avatar).toHaveCount(0);
    await expect(page.getByText(caption)).toHaveCount(0);
    if (mode === 'sprite') {
      const after = await stats();
      expect(after.programsDeleted).toBe(1);
      await page.waitForTimeout(150);
      expect((await stats()).frames).toBe(after.frames);
    }
    expect(requests.filter((item) => item.offer)).toHaveLength(1);
    expect(requests.filter((item) => item.action === 'end')).toHaveLength(1);
    expect(await page.evaluate(() => window.fakeMic.stopped)).toBe(true);
    expect([...portraits]).toEqual(['/speaking/months/m12.webp']);
    expect(external).toEqual([]);
    expect(errors).toEqual([]);
  });
}
