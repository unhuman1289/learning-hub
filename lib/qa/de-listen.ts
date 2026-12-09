import { dialRealtimeTts, realtimeTts } from '../../build/realtime-tts.ts';
import { ApiError } from '../api-error.ts';
import { audioVariant } from '../audio/hash.mjs';
import { openAiRealtimeLanguageVoices } from '../audio/openai-voices.ts';
import { MAX_PCM_WAV_BYTES, MAX_PCM_WAV_DURATION_MS, PCM_WAV_HEADER_BYTES, pcmWavDurationMs } from '../audio/wav.ts';
import { householdMode, manageActive, profileFromCookie, type HouseholdBindings } from '../household.ts';
import { notebookLanguageSql } from '../subjects/intent.ts';
import { audioSpec, LINE, QA_VERSION, SUNSET } from './de-listen-fixture.ts';

export type QaEnv = Pick<Cloudflare.Env, 'OPENAI_ENABLED' | 'OPENAI_API_KEY' | 'UPLOADS'> &
  HouseholdBindings & { QA_DE_LISTEN_GRANT?: string };
type Viewer = { id: string; role?: string | null };
type Grant = { learnerId: string; subjectId: string; expires: number };
type AuthDb = Pick<D1Database, 'prepare'>;
type Voice = 'f' | 'm';
const voices = { f: 'marin', m: 'cedar' } as const;
const privateHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
const missing = () => new ApiError(404, 'Không tìm thấy bản xem thử.');
const unavailable = () => new ApiError(503, 'Âm thanh chưa sẵn sàng.');

export function readGrant(env: QaEnv, now: number): Grant {
  const match = /^([A-Za-z0-9_-]{1,128}):(sub_[a-f0-9]{20}):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)$/
    .exec(env.QA_DE_LISTEN_GRANT ?? '');
  if (!match || match[0] !== env.QA_DE_LISTEN_GRANT || !Number.isFinite(now)) throw missing();
  const [, learnerId, subjectId, iso] = match;
  const expires = Date.parse(iso);
  const canonical = iso.includes('.') ? iso : iso.replace('Z', '.000Z');
  if (!Number.isFinite(expires) || new Date(expires).toISOString() !== canonical ||
      now >= expires || expires > Date.parse(SUNSET) || expires - now > 72 * 60 * 60 * 1000) throw missing();
  return { learnerId, subjectId, expires };
}

async function authorizeTarget(db: AuthDb, grant: Grant) {
  // The owner's grant attests to adulthood. The database role is an additional deny check.
  const row = await db.prepare(`SELECT s.title FROM subjects s JOIN user u ON u.id=s.learner_id
    JOIN learner_settings ls ON ls.user_id=u.id
    WHERE s.id=? AND s.learner_id=? AND s.status='active' AND s.sensitivity='normal'
      AND (${notebookLanguageSql('s')})='de-DE'
      AND u.status='active' AND ls.role='adult'
      AND NOT EXISTS (SELECT 1 FROM guardians g WHERE g.learner_id=u.id)`)
    .bind(grant.subjectId, grant.learnerId).first<{ title: string }>();
  if (!row) throw missing();
  return row;
}

export async function authorizeViewer(db: () => AuthDb, viewer: Viewer | null, env: QaEnv, now = Date.now()) {
  const grant = readGrant(env, now);
  if (viewer?.id !== grant.learnerId) throw missing();
  return authorizeTarget(db(), grant);
}

export async function canPrepareInHousehold(
  db: () => AuthDb, viewer: Viewer | null, cookies: string | null, env: QaEnv, now = Date.now(),
) {
  if (!(await manageActive(cookies, env.PROFILE_COOKIE_SECRET, now))) return false;
  if ((await profileFromCookie(cookies, env.PROFILE_COOKIE_SECRET)) !== (viewer?.id ?? null)) return false;
  return Boolean(await db().prepare("SELECT 1 FROM household_settings WHERE id=1 AND manage_pin_sha256 <> ''").bind().first());
}

export async function authorizeManageOnlyPreview(db: () => AuthDb, cookies: string | null, env: QaEnv, now = Date.now()) {
  if (!householdMode(env) || !(await canPrepareInHousehold(db, null, cookies, env, now))) throw missing();
  await authorizeTarget(db(), readGrant(env, now));
}

async function assetFor(voice: Voice) {
  const { hash } = await audioVariant(audioSpec, openAiRealtimeLanguageVoices['de-DE'], voice);
  return { hash, key: 'qa/' + QA_VERSION + '/' + hash + '.wav' };
}

function ready(object: R2Object | null) {
  if (!object || object.httpMetadata?.contentType !== 'audio/wav' ||
      !Number.isSafeInteger(object.size) || object.size <= PCM_WAV_HEADER_BYTES || object.size > MAX_PCM_WAV_BYTES) return false;
  // Match pcmWavDurationMs's operation order at half-millisecond boundaries.
  const duration = Math.max(1, Math.round((object.size - PCM_WAV_HEADER_BYTES) / 48_000 * 1_000));
  return (object.size - PCM_WAV_HEADER_BYTES) % 2 === 0 && duration <= MAX_PCM_WAV_DURATION_MS &&
    object.customMetadata?.durationMs === String(duration);
}

async function hasEmptyBody(body: Request['body']) {
  if (!body) return true;
  if (body.locked) return false;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_000); });
    // Workerd can wrap an empty POST in a stream. Bound both the wait and empty chunks.
    for (let reads = 0; reads < 8; reads++) {
      const part = await Promise.race([reader.read(), timeout]);
      if (!part || part.value?.byteLength) return false;
      if (part.done) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function prepareQaListening(
  db: () => AuthDb, viewer: Viewer | null, req: Request, env: QaEnv,
  fetcher: typeof fetch = fetch, clock: () => number = Date.now,
) {
  const household = householdMode(env);
  if (!household) {
    if (!viewer) throw new ApiError(401, 'Cần đăng nhập.');
    if (viewer.role !== 'admin') throw new ApiError(403, 'Cần quyền quản lý.');
  }
  const url = new URL(req.url);
  if (req.headers.get('Origin') !== url.origin) throw new ApiError(403, 'Nguồn yêu cầu không hợp lệ.');
  const length = req.headers.get('Content-Length');
  if ((length !== null && length !== '0') || req.url.includes('?') || !(await hasEmptyBody(req.body)))
    throw new ApiError(400, 'Yêu cầu xem thử phải để trống.');
  const now = clock();
  const grant = readGrant(env, now);
  if (viewer && viewer.id !== grant.learnerId) throw missing();
  if (household && !(await canPrepareInHousehold(db, viewer, req.headers.get('cookie'), env, now)))
    throw new ApiError(403, 'Cần quyền quản lý.');
  await authorizeTarget(db(), grant);
  const { OPENAI_API_KEY: key, UPLOADS: bucket } = env;
  if (env.OPENAI_ENABLED !== 'true' || !key || !bucket) throw unavailable();

  try {
    for (const voice of ['f', 'm'] as const) {
      if (clock() >= grant.expires) throw missing();
      const asset = await assetFor(voice);
      if (ready(await bucket.head(asset.key))) continue;
      // The marker is written before the dial and retained on every failure.
      const onlyIf = { etagDoesNotMatch: '*' };
      const reservation = await bucket.put(asset.key + '.reserve', '1', { onlyIf });
      if (!reservation) {
        if (ready(await bucket.head(asset.key))) continue;
        throw new ApiError(409, 'Đã dùng lượt tạo âm thanh.');
      }
      if (clock() >= grant.expires) throw missing();
      await authorizeTarget(db(), grant);
      if (clock() >= grant.expires) throw missing();
      const signal = AbortSignal.timeout(45_000);
      const socket = await dialRealtimeTts(key, fetcher, signal);
      if (signal.aborted) {
        socket.close();
        throw unavailable();
      }
      const wav = await realtimeTts({
        text: LINE, voice: voices[voice], locale: audioSpec.lang, rate: audioSpec.rate,
        signal, timeoutMs: 45_000, dial: () => socket,
      });
      const duration = pcmWavDurationMs(wav);
      if (!duration) throw unavailable();
      await bucket.put(asset.key, wav, {
        onlyIf, httpMetadata: { contentType: 'audio/wav' }, customMetadata: { durationMs: String(duration) },
      });
      const stored = await bucket.head(asset.key);
      if (!stored || !ready(stored) || stored.size !== wav.byteLength || stored.customMetadata?.durationMs !== String(duration))
        throw unavailable();
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unavailable();
  }
  if (clock() >= grant.expires) throw missing();
  return { ready: { f: true, m: true } };
}

function rangeOf(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const suffix = !match[1];
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = suffix || !match[2] ? size - 1 : Math.min(size - 1, Number(match[2]));
  return start <= end ? { offset: start, length: end - start + 1 } : null;
}

export async function serveAudio(
  db: () => AuthDb, viewer: Viewer | null, env: QaEnv, req: Request, voice: string, now = Date.now(),
) {
  if ((voice !== 'f' && voice !== 'm') || req.url.includes('?')) throw missing();
  await authorizeViewer(db, viewer, env, now);
  const bucket = env.UPLOADS;
  if (!bucket) throw missing();
  const asset = await assetFor(voice);
  const other = await assetFor(voice === 'f' ? 'm' : 'f');
  const [selected, paired] = await Promise.all([bucket.head(asset.key), bucket.head(other.key)]);
  if (!selected || !ready(selected) || !ready(paired)) throw missing();

  const etag = '"' + asset.hash + '"';
  const headers = new Headers({
    ...privateHeaders, 'Content-Type': 'audio/wav', 'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes', ETag: etag,
  });
  const ifRange = req.headers.get('If-Range');
  const requested = !ifRange || ifRange === etag ? req.headers.get('Range') : null;
  const range = requested !== null ? rangeOf(requested, selected.size) : null;
  if (requested !== null && !range) {
    headers.set('Content-Range', 'bytes */' + selected.size);
    return new Response(null, { status: 416, headers });
  }
  const object = await bucket.get(asset.key, { range: range ?? undefined, onlyIf: { etagMatches: selected.etag } });
  if (!object || !('body' in object)) throw missing();
  headers.set('Content-Length', String(range?.length ?? selected.size));
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${selected.size}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
