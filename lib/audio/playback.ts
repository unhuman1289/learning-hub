import { resolveLearner } from '../access.ts';
import { ApiError } from '../api-error.ts';
import type { Db } from '../subjects/service.ts';
import { AUDIO_HASH } from './hash.mjs';
import { matchesScopedAudioObject } from './lesson-key.mjs';
import {readScopedAudioVersion} from './scoped-version.ts';
import { exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || !size) return null;
  const suffix = !match[1];
  const start = suffix ? Math.max(0, size - Number(match[2])) : Number(match[1]);
  const end = suffix || !match[2] ? size - 1 : Math.min(size - 1, Number(match[2]));
  return start <= end ? { offset: start, length: end - start + 1 } : null;
}

export async function playAudio(
  db: Db, bucket: Pick<R2Bucket, 'get'>, viewer: Parameters<typeof resolveLearner>[1], req: Request, hash: string,
) {
  const missing = () => new ApiError(404, 'Không tìm thấy âm thanh.');
  if (!AUDIO_HASH.test(hash)) throw missing();
  const target = new URL(req.url);
  if (!target.searchParams.has('learner')) {
    // A bare item URL also works when the viewer opened a child's lesson or is in admin mode.
    const owner = await db.prepare(`SELECT learner_id FROM lesson_items
      WHERE (audio_hash_f=? OR audio_hash_m=?) AND (learner_id=? OR ?=1 OR EXISTS
        (SELECT 1 FROM guardians WHERE guardian_id=? AND learner_id=lesson_items.learner_id))
      ORDER BY (learner_id=?) DESC LIMIT 1`)
      .bind(hash, hash, viewer.id, Number(viewer.role === 'admin'), viewer.id, viewer.id).first<{ learner_id: string }>();
    if (!owner) throw missing();
    target.searchParams.set('learner', owner.learner_id);
  }
  const learner = await resolveLearner(db, viewer, new Request(target), 'read_work');
  if (learner instanceof Response) return learner;
  const asset = await db.prepare(`SELECT a.bytes,a.r2_key,i.payload,i.audio_hash_f,i.lesson_id FROM audio_assets a
    JOIN lesson_items i ON i.learner_id=? AND (i.audio_hash_f=a.hash OR i.audio_hash_m=a.hash)
    WHERE a.hash=? AND (substr(a.r2_key,1,10)<>'audio/les_' OR
      a.r2_key IN ('audio/'||i.lesson_id||'/'||a.hash||'.wav',
                   'audio/'||i.lesson_id||'/'||a.hash||'.aac',
                   'audio/'||i.lesson_id||'/'||a.hash||'.m4a')) LIMIT 1`)
    .bind(learner,hash).first<{ bytes: number; r2_key: string; payload:string; audio_hash_f:string; lesson_id:string }>();
  if (!asset || !matchesScopedAudioObject(hash,asset.r2_key,asset.lesson_id)) throw missing();
  const audio = JSON.parse(asset.payload).audio;
  const extended = Array.isArray(audio?.lines) && exceedsLegacyListeningLimit(audio);
  const scoped=asset.r2_key.startsWith('audio/les_');
  const role=asset.audio_hash_f===hash?'f':'m';
  if(scoped&&await db.prepare('SELECT 1 FROM scoped_audio_retirements WHERE hash=? AND lesson_id=? AND dispatched_at IS NOT NULL')
      .bind(hash,asset.lesson_id).first())throw missing();
  const scopedReceipt=scoped?await readScopedAudioVersion(db,hash,asset.lesson_id,role):null;
  if(scoped&&(!scopedReceipt||scopedReceipt.object_key!==asset.r2_key||scopedReceipt.bytes!==asset.bytes))throw missing();
  const original = extended && await db.prepare(`SELECT v.object_version FROM listening_original_voices v
    JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
    WHERE v.hash=? AND v.object_key=? AND v.bytes=? AND v.voice_role=?`).bind(hash,asset.r2_key,asset.bytes,role).first<{object_version:string}>();
  if (extended && !original) throw missing();
  if (scopedReceipt && original && scopedReceipt.object_version!==original.object_version) throw missing();
  const expectedVersion=scopedReceipt?.object_version||(original ? original.object_version : undefined);
  const etag = '"' + hash + '"';
  const headers = new Headers({
    'Cache-Control': extended || scoped ? 'private, no-store' : 'private, max-age=31536000, immutable',
    'Content-Type': asset.r2_key.endsWith('.wav') ? 'audio/wav' : asset.r2_key.endsWith('.aac') ? 'audio/aac' : 'audio/mp4',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    ETag: etag,
    Vary: 'Cookie',
  });
  const noneMatch = req.headers.get('If-None-Match');
  const cached = !extended && !scoped && noneMatch?.split(',').some(value => ['*', etag, 'W/' + etag].includes(value.trim()));
  if (cached) return new Response(null, { status: 304, headers });
  const ifRange = req.headers.get('If-Range');
  const requested = !ifRange || ifRange === etag ? req.headers.get('Range') : null;
  const range = requested ? byteRange(requested, asset.bytes) : null;
  if (!cached && requested && !range) {
    headers.set('Content-Range', 'bytes */' + asset.bytes);
    headers.set('Cache-Control', 'private, no-store');
    return new Response(null, { status: 416, headers });
  }
  const object = await bucket.get(asset.r2_key, !cached && range ? { range } : undefined);
  if (!object) throw missing();
  if (expectedVersion && (object.key!==asset.r2_key || object.size!==asset.bytes || object.version!==expectedVersion)) {
    await object.body?.cancel();
    throw missing();
  }
  headers.set('Content-Length', String(range?.length ?? asset.bytes));
  if (range) headers.set('Content-Range', `bytes ${range.offset}-${range.offset + range.length - 1}/${asset.bytes}`);
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
