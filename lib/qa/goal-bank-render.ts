import { Buffer } from 'node:buffer';
import { dialRealtimeTts, realtimeTts } from '../../build/realtime-tts.ts';
import { canonical } from '../ai-jobs/context/common.ts';
import { goalListenBank } from '../audio/goal-listen-bank.ts';
import { OPENAI_REALTIME_SPEECH_MODEL } from '../audio/openai-voices.ts';
import { PCM_WAV_HEADER_BYTES, pcmWav, pcmWavDurationMs } from '../audio/wav.ts';
import { sha256Hex } from '../hash.ts';
import { householdMode, type HouseholdBindings } from '../household.ts';
import { canPrepareInHousehold } from './de-listen.ts';
import { hasEmptyBody } from './empty-body.ts';

const PAGE = '/qa/goal-bank-render';
const POST = '/api/admin/qa/goal-bank-render';
const VERSION = 'goal-listen-render-v1';
const PREFIX = 'qa/' + VERSION + '/';
const RESERVATION = PREFIX + 'reserved';
const BUNDLE = PREFIX + 'bundle.json';
const SUNSET = Date.UTC(2026, 11, 16);
const MAX_SCOPE_MS = 30 * 60_000;
const TURN_TIMEOUT_MS = 18_000;
const MAX_TURN_PCM_BYTES = 10 * 48_000;
const VARIANT_COUNT = 4;
const TURN_COUNT = 16;
const MAX_BUNDLE_BYTES = 11 * 1024 * 1024; // Four WAVs, base64 encoded, plus metadata.
const onlyIf = { etagDoesNotMatch: '*' };
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff' };
const status = (state: string, code: number) => Response.json({ ready: false, state }, { status: code, headers });
const missing = () => status('not_found', 404);
const uncertain = () => status('unconfirmed', 503);
const spent = () => status('reserved', 409);
const conflict = () => status('storage_conflict', 409);
const ready = () => Response.json({ ready: true, variants: VARIANT_COUNT }, { headers });

type RenderEnv = HouseholdBindings & Pick<Cloudflare.Env,
  'OPENAI_API_KEY' | 'OPENAI_ENABLED' | 'UPLOADS' | 'GOAL_LISTEN_RENDER_GRANT' | 'DB'>;
const entries = [
  goalListenBank.find(entry => entry.id === 'de-bakery-v1' && entry.audio.lang === 'de-DE' &&
    entry.sha256 === 'ad1dd0d17ff2f94a02771ea29c70bc6ad5a4195f398fb04bf341693c6faf4514'),
  goalListenBank.find(entry => entry.id === 'zh-cafe-v1' && entry.audio.lang === 'zh-CN' &&
    entry.sha256 === '9d5201de4785467f073708b50754ff83e9457eed598cbf6a35d8c0c8c64ebf6d'),
] as const;
const voices = { f: { a: 'marin', b: 'cedar' }, m: { a: 'cedar', b: 'marin' } } as const;

function expiry(value: string | undefined, now: number) {
  const match = /^goal-listen-render-v1:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)$/.exec(value ?? '');
  if (!match || match[0] !== value) return 0;
  const iso = match[1];
  const expires = Date.parse(iso);
  if (!Number.isFinite(expires) || new Date(expires).toISOString() !== (iso.includes('.') ? iso : iso.replace('Z', '.000Z'))) return 0;
  return expires > now && expires - now <= MAX_SCOPE_MS && expires <= SUNSET ? expires : 0;
}

function scopeClock(clock: () => number, start: number, expires: number) {
  let last = start;
  return () => {
    if (last === expires) return 0;
    const now = clock();
    // A bad reading closes this request even if the underlying clock recovers.
    last = Number.isSafeInteger(now) && now >= last && now < expires ? now : expires;
    return expires - last;
  };
}

const sha256 = async (bytes: ArrayBuffer) => Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');

function storedDigest(object: R2Object) {
  const digest = object.checksums.sha256;
  if (object.key !== BUNDLE || object.httpMetadata?.contentType !== 'application/json' ||
      object.customMetadata?.version !== VERSION || object.customMetadata.variants !== String(VARIANT_COUNT) ||
      object.customMetadata.responses !== String(TURN_COUNT) ||
      !Number.isSafeInteger(object.size) || object.size <= 0 || object.size > MAX_BUNDLE_BYTES ||
      !digest || digest.byteLength !== 32) return null;
  return Buffer.from(digest).toString('hex');
}

async function makeBundle(key: string, fetcher: typeof fetch, remainingMs: () => number) {
  const variants = [];
  let responses = 0;
  for (const entry of entries) {
    if (!entry || entry.audio.rate !== 0.8 || entry.audio.lines.length !== 4) throw Error('bank_scope');
    const { audio: { lang, rate, lines } } = entry;
    let firstDigest: string | undefined;
    for (const variant of ['f', 'm'] as const) {
      const turns: Uint8Array[] = [];
      for (const { speaker, text } of lines) {
        const remaining = remainingMs();
        if (remaining <= 0 || ++responses > TURN_COUNT) throw Error('turn_scope');
        const signal = AbortSignal.timeout(Math.min(TURN_TIMEOUT_MS, remaining));
        const socket = await dialRealtimeTts(key, fetcher, signal);
        if (signal.aborted || !remainingMs()) {
          socket.close();
          throw Error('turn_scope');
        }
        const wav = await realtimeTts({
          text, voice: voices[variant][speaker], locale: lang, rate, signal, dial: () => socket,
          limits: { maxOutputTokens: 256, maxPcmBytes: MAX_TURN_PCM_BYTES, inScope: () => remainingMs() > 0 },
        });
        if (!pcmWavDurationMs(wav) || wav.byteLength > PCM_WAV_HEADER_BYTES + MAX_TURN_PCM_BYTES) throw Error('turn_wav');
        turns.push(new Uint8Array(wav, PCM_WAV_HEADER_BYTES));
      }
      const wav = pcmWav(turns);
      const durationMs = pcmWavDurationMs(wav);
      if (!durationMs) throw Error('variant_wav');
      const digest = await sha256(wav);
      if (firstDigest === digest) throw Error('identical_variants');
      firstDigest = digest;
      variants.push({ entry: entry.id, entrySha256: entry.sha256, variant, locale: lang, rate, voices: voices[variant],
        durationMs, bytes: wav.byteLength, sha256: digest, wavBase64: Buffer.from(wav).toString('base64') });
    }
  }
  if (responses !== TURN_COUNT || variants.length !== VARIANT_COUNT) throw Error('bundle_scope');
  return new TextEncoder().encode(JSON.stringify({ version: VERSION, model: OPENAI_REALTIME_SPEECH_MODEL,
    sampleRateHz: 24_000, channels: 1, bitDepth: 16, responses, variants }));
}

async function render(env: RenderEnv, fetcher: typeof fetch, remainingMs: () => number) {
  const { UPLOADS: bucket, OPENAI_API_KEY: key } = env;
  if (!bucket) return uncertain();
  const prior = await bucket.head(BUNDLE);
  if (!remainingMs()) return missing();
  if (prior) return storedDigest(prior) ? ready() : conflict();
  if (env.OPENAI_ENABLED !== 'true' || !key) return uncertain();
  for (const entry of entries) {
    if (!entry || entry.audio.rate !== 0.8 || entry.audio.lines.length !== 4 ||
        await sha256Hex(canonical(entry.audio)) !== entry.sha256) return uncertain();
  }
  if (!remainingMs()) return missing();

  // An ambiguous reservation never authorizes inference. Only the successful creator may dial.
  const reservation = await bucket.put(RESERVATION, '1', { onlyIf });
  if (!remainingMs()) return missing();
  if (!reservation) {
    const existing = await bucket.head(BUNDLE);
    if (!remainingMs()) return missing();
    return existing ? (storedDigest(existing) ? ready() : conflict()) : spent();
  }

  const bytes = await makeBundle(key, fetcher, remainingMs);
  if (bytes.byteLength > MAX_BUNDLE_BYTES) return uncertain();
  const digest = await sha256(bytes.buffer);
  if (!remainingMs()) return missing();
  let putFailed = false;
  try {
    await bucket.put(BUNDLE, bytes, {
      onlyIf, sha256: digest, httpMetadata: { contentType: 'application/json' },
      customMetadata: { version: VERSION, variants: String(VARIANT_COUNT), responses: String(TURN_COUNT) },
    });
  } catch {
    // A write may have landed despite the error. Read back once and never write again.
    putFailed = true;
  }
  const stored = await bucket.head(BUNDLE);
  if (!remainingMs()) return missing();
  if (!stored) return putFailed ? uncertain() : conflict();
  return stored.size === bytes.byteLength && storedDigest(stored) === digest ? ready() : conflict();
}

function page() {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html>
<html lang="vi"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Tạo âm thanh thử</title>
<style nonce="${nonce}">
body{margin:0;background:#f4f4f6;color:#303139;font:1rem/1.5 system-ui}
main{max-width:32rem;margin:2rem auto;padding:1.5rem;background:#fefdfa}
button{color:white;background:#9b4268;border:0;border-radius:.375rem;padding:.75rem 1rem;font:inherit;cursor:pointer}
button:focus-visible{outline:2px solid #833657;outline-offset:3px}button:disabled{opacity:.65;cursor:default}
</style>
<main><h1>Tạo âm thanh thử</h1>
<p>Hai hội thoại mẫu tiếng Đức và tiếng Trung, mỗi hội thoại có hai bản đổi giọng. Chỉ có một lượt tạo.</p>
<button type="button" id="render">Tạo gói âm thanh</button>
<p id="status" role="status"></p></main>
<script nonce="${nonce}">
const button = document.getElementById('render');
const status = document.getElementById('status');
button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = 'Đang tạo gói âm thanh…';
  let message = 'Chưa xác nhận được gói âm thanh.';
  try {
    const response = await fetch('${POST}', {method: 'POST', credentials: 'same-origin', redirect: 'error'});
    const result = await response.json();
    if (response.ok && result.ready === true && result.variants === 4) {
      message = 'Đã lưu đủ bốn bản trong gói riêng. Hãy tải gói từ Cloudflare để nghe kiểm tra.';
    } else if (result.state === 'reserved') {
      message = 'Lượt tạo đã được giữ. Chưa xác nhận có gói hoàn chỉnh.';
    } else if (result.state === 'storage_conflict') {
      message = 'Gói đang lưu không khớp. Hãy kiểm tra trong Cloudflare.';
    } else if (response.status === 404) {
      message = 'Phiên cho phép tạo âm thanh đã hết hoặc không hợp lệ.';
    }
  } catch {}
  status.textContent = message;
}, {once: true});
</script></html>`, { headers: {
    ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
  } });
}

/** Called only after the Worker's existing household gate. Null means the request is for another route. */
export async function goalBankRenderRoute(req: Request, env: RenderEnv, fetcher = fetch, clock = Date.now) {
  const { origin, pathname } = new URL(req.url);
  if (pathname !== PAGE && pathname !== POST) return null;
  if (req.url.includes('?') || req.method !== (pathname === PAGE ? 'GET' : 'POST')) return missing();
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) return missing();
  const expires = expiry(env.GOAL_LISTEN_RENDER_GRANT, now);
  if (!expires || !householdMode(env) || !env.DB) return missing();
  if (pathname === POST && req.headers.get('Origin') !== origin) return missing();

  const remainingMs = scopeClock(clock, now, expires);
  const db = env.DB;
  if (!(await canPrepareInHousehold(() => db, null, req.headers.get('cookie'), env, now).catch(() => false))) return missing();
  try {
    if (!remainingMs()) return missing();
    if (pathname === PAGE) return page();
    const length = req.headers.get('Content-Length');
    if ((length !== null && length !== '0') || !(await hasEmptyBody(req.body))) return missing();
    if (!remainingMs()) return missing();
    return await render(env, fetcher, remainingMs);
  } catch {
    return remainingMs() ? uncertain() : missing();
  }
}
