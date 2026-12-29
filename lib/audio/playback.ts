import { resolveLearner } from '../access.ts';
import { ApiError } from '../api-error.ts';
import type { Db } from '../subjects/service.ts';
import { AUDIO_HASH } from './hash.mjs';
import { matchesScopedAudioObject } from './lesson-key.mjs';
import { readScopedAudioVersion } from './scoped-version.ts';
import { exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';
import { playbackWindow } from './playback-window.ts';

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const suffix = !match[1];
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = suffix || !match[2] ? size - 1 : Math.min(size - 1, Number(match[2]));
  return start <= end ? { offset: start, length: end - start + 1 } : null;
}

type Asset = { bytes: number; r2_key: string; payload: string; audio_hash_f: string; lesson_id: string };
const missing = () => new ApiError(404, 'Không tìm thấy âm thanh.');

export async function playAudio(
  db: Db, bucket: Pick<R2Bucket, 'get'> & Partial<Pick<R2Bucket, 'head'>>,
  viewer: Parameters<typeof resolveLearner>[1], req: Request, hash: string, clock = () => new Date(),
) {
  if (!AUDIO_HASH.test(hash)) throw missing();
  const target = new URL(req.url);
  const scope = target.searchParams.get('lesson');
  if (target.searchParams.getAll('lesson').length > 1 || target.searchParams.getAll('learner').length > 1 ||
      (scope !== null && !/^[a-zA-Z0-9_-]{1,128}$/.test(scope))) throw missing();
  if (!target.searchParams.has('learner')) {
    const owner = await db.prepare(`SELECT learner_id FROM lesson_items
      WHERE (audio_hash_f=?1 OR audio_hash_m=?1) AND ${scope === null ? '?2 IS NULL' : 'lesson_id=?2'}
      AND (learner_id=?3 OR ?4=1 OR EXISTS
        (SELECT 1 FROM guardians WHERE guardian_id=?3 AND learner_id=lesson_items.learner_id))
      ORDER BY (learner_id=?3) DESC, learner_id LIMIT 1`)
      .bind(hash, scope, viewer.id, Number(viewer.role === 'admin')).first<{ learner_id: string }>();
    if (!owner) throw missing();
    target.searchParams.set('learner', owner.learner_id);
  }
  const learner = await resolveLearner(db, viewer, new Request(target), 'read_work');
  if (learner instanceof Response) return learner;

  // New URLs name a lesson. Do not silently substitute a different reference
  // when an old bare URL could belong to more than one completed/open lesson.
  const readAsset = () => db.prepare(`SELECT a.bytes,a.r2_key,i.payload,i.audio_hash_f,i.lesson_id
    FROM audio_assets a JOIN lesson_items i ON i.learner_id=?1 AND (i.audio_hash_f=a.hash OR i.audio_hash_m=a.hash)
    JOIN learning_lessons l ON l.id=i.lesson_id AND l.user_id=i.learner_id AND l.subject_id=i.subject_id
    WHERE a.hash=?2 AND i.stimulus='audio' AND (?3 IS NULL OR i.lesson_id=?3)
    ORDER BY i.lesson_id,i.item_id LIMIT 1`).bind(learner, hash, scope).first<Asset>();
  const asset = await readAsset();
  if (!asset || !matchesScopedAudioObject(hash,asset.r2_key,asset.lesson_id)) throw missing();
  const audio = JSON.parse(asset.payload).audio;
  const extended = Array.isArray(audio?.lines) && exceedsLegacyListeningLimit(audio);
  const scoped = asset.r2_key.startsWith('audio/les_');
  const role = asset.audio_hash_f === hash ? 'f' : 'm';
  const accessible = async () => {
    const grant = await playbackWindow(db, learner, asset.lesson_id, clock(), scoped, scope === null ? hash : undefined);
    // The D1 query itself can straddle the deadline.
    return !grant.unavailable && (!grant.expiresAt || +clock() < Date.parse(grant.expiresAt));
  };
  if (!await accessible()) throw missing();
  const generation = async () => {
    const receipt = scoped ? await readScopedAudioVersion(db,hash,asset.lesson_id,role) : null;
    if (scoped && (!receipt || receipt.object_key!==asset.r2_key || receipt.bytes!==asset.bytes)) throw missing();
    const original = extended && await db.prepare(`SELECT v.object_version FROM listening_original_voices v
      JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
      WHERE v.hash=? AND v.object_key=? AND v.bytes=? AND v.voice_role=?`)
      .bind(hash,asset.r2_key,asset.bytes,role).first<{object_version:string}>();
    if (extended && !original) throw missing();
    if (receipt && original && receipt.object_version!==original.object_version) throw missing();
    return receipt?.object_version || (original ? original.object_version : undefined);
  };
  const expectedVersion = await generation();
  const etag = '"' + hash + '"';
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    'Content-Type': asset.r2_key.endsWith('.wav') ? 'audio/wav' : asset.r2_key.endsWith('.aac') ? 'audio/aac' : 'audio/mp4',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    ETag: etag,
    Vary: 'Cookie',
  });
  // A 304 would permit reuse of bytes cached by an older reader.
  const ifRange = req.headers.get('If-Range');
  const requested = !ifRange || ifRange === etag ? req.headers.get('Range') : null;
  const range = requested ? byteRange(requested, asset.bytes) : null;
  if (requested && !range) {
    headers.set('Content-Range', 'bytes */' + asset.bytes);
    return new Response(null, { status: 416, headers });
  }
  const headOnly = req.method === 'HEAD';
  const object = headOnly && bucket.head ? await bucket.head(asset.r2_key)
    : await bucket.get(asset.r2_key, range ? { range } : undefined);
  if (!object) throw missing();
  const body = 'body' in object ? (object as R2ObjectBody).body : null;
  try {
    if (expectedVersion) {
      if (object.key!==asset.r2_key || object.size!==asset.bytes || object.version!==expectedVersion ||
          await generation()!==expectedVersion) throw missing();
      if (bucket.head && !headOnly) {
        const live = await bucket.head(asset.r2_key);
        if (!live || live.key!==asset.r2_key || live.size!==asset.bytes || live.version!==expectedVersion) throw missing();
      }
    }
    // Never return bytes authorized only by a stale pre-GET observation.
    const current = await readAsset();
    if (!current || current.lesson_id!==asset.lesson_id || current.r2_key!==asset.r2_key ||
        current.bytes!==asset.bytes || current.audio_hash_f!==asset.audio_hash_f || current.payload!==asset.payload ||
        !await accessible()) throw missing();
  } catch (error) {
    await body?.cancel?.();
    throw error;
  }
  headers.set('Content-Length', String(range?.length ?? asset.bytes));
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.bytes}`);
  if (headOnly) await body?.cancel?.();
  return new Response(headOnly ? null : body, { status: range ? 206 : 200, headers });
}
