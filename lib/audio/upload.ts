import {claimScopedAudioWrite} from './scoped-write-claim.ts';
import {insertScopedAudioVersion,verifiedScopedAudioVersion} from './scoped-version.ts';
import {audioObjectKey,lessonAudioVariant,plannedAudioLessonId} from './lesson-key.mjs';
import {allowedAudioTarget,audioTarget} from './lesson-destination.ts';
import { createAudioObject } from './create.ts';
import { z } from 'zod/v4';
import { ApiError } from '../api-error.ts';
import { audioSpec, exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { Job } from '../ai-jobs/context/common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../automation/privacy.ts';
import { audioByteDigest, readVerifiedAudioBytes, verifyAudioBytes, type AudioReadBucket } from './content-receipt.ts';
import { extendedListeningWriteSql, isMeasuredListeningLease } from './listening-authoring.ts';
import { openAiLeaseClientId } from '../ai-jobs/assessment-recovery.ts';
import { confirmedOriginalListeningVoice, extendedListeningScope } from './listening-original-voices.ts';
import { AUDIO_HASH, audioVariant } from './hash.mjs';
import { m4aDurationMs } from './mp4.ts';
import { aacDurationMs } from './aac.ts';

import { MAX_AUDIO_BYTES, MAX_PCM_WAV_BYTES, pcmWavDurationMs } from './wav.ts';
import { OPENAI_REALTIME_VOICE_PREFIX, OPENAI_VOICE_PREFIX, realtimeSynthesisPair } from './openai-voices.ts';
export { MAX_AUDIO_BYTES } from './wav.ts';
export class AudioStorageError extends ApiError {
  readonly code;
  constructor(code: 'r2_put_failed' | 'r2_head_failed' | 'r2_object_unconfirmed' | 'audio_asset_write_failed') {
    super(503, 'Chưa xác nhận tệp âm thanh.');
    this.code = code;
  }
}

const metadata = z.object({ audio: audioSpec, variant: z.enum(['f', 'm']),target:audioTarget.optional() }).strict();

function readMetadata(req: Request) {
  const header = req.headers.get('X-Audio-Spec') ?? '';
  if (!/^[A-Za-z0-9+/=]{1,8192}$/.test(header)) throw new ApiError(400, 'Thiếu thông tin tạo âm thanh.');
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(header), c => c.charCodeAt(0)));
    return metadata.parse(JSON.parse(decoded));
  } catch {
    throw new ApiError(400, 'Thông tin tạo âm thanh không hợp lệ.');
  }
}

async function readAudio(req: Request, wav: boolean) {
  const maxBytes = wav ? MAX_PCM_WAV_BYTES : MAX_AUDIO_BYTES;
  const exceeded = wav ? 'Âm thanh WAV vượt 120 giây.' : 'Âm thanh vượt 1 MB.';
  if (Number(req.headers.get('Content-Length')) > maxBytes) throw new ApiError(413, exceeded);
  if (!req.body) throw new ApiError(400, 'Thiếu tệp âm thanh.');
  const reader = req.body.getReader();
  const buffer = new Uint8Array(maxBytes);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (size + chunk.value.byteLength > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, exceeded);
      }
      buffer.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return buffer.buffer.slice(0, size);
}

export async function uploadAudio(
  db: EvidenceDb, bucket: Pick<R2Bucket, 'put'> & AudioReadBucket, req: Request, job: Job, hash: string,
  recheckLease: () => Promise<unknown>, now = new Date(), allowInternalWav = false,
) {
  if (job.kind !== 'plan' || !AUDIO_HASH.test(hash)) throw new ApiError(404, 'Không tìm thấy âm thanh.');
  const mime = req.headers.get('Content-Type')?.toLowerCase();
  if (mime !== 'audio/mp4' && mime !== 'audio/aac' && !(allowInternalWav && mime==='audio/wav'))
    throw new ApiError(415, 'Định dạng âm thanh không được hỗ trợ.');
  const { audio, variant,target } = readMetadata(req);
  const context = JSON.parse(job.context_snapshot!) as PlanContext;
  const extended = exceedsLegacyListeningLimit(audio);
  if (extended && (!allowInternalWav || mime !== 'audio/wav' || !isMeasuredListeningLease(job) || job.lease_client_id!==openAiLeaseClientId ||
      context.subjects.some(subject => subject.sensitivity !== 'normal')))
    throw new ApiError(409, 'Lượt này chưa được cấp hội thoại dài.');
  const admittedPair = context.tts?.voices[audio.lang];
  if (!admittedPair || !context.tts?.languages.includes(audio.lang)) throw new ApiError(409, 'Lease chưa có giọng đọc cho ngôn ngữ này.');
  const pair = allowInternalWav && mime === 'audio/wav' ? realtimeSynthesisPair(admittedPair) ?? admittedPair : admittedPair;
  const openai = pair.f.startsWith(OPENAI_VOICE_PREFIX) && pair.m.startsWith(OPENAI_VOICE_PREFIX);
  const realtime = pair.f.startsWith(OPENAI_REALTIME_VOICE_PREFIX) && pair.m.startsWith(OPENAI_REALTIME_VOICE_PREFIX);
  if (mime !== (realtime ? 'audio/wav' : openai ? 'audio/aac' : 'audio/mp4'))
    throw new ApiError(415, 'Định dạng âm thanh không khớp giọng đọc.');
  const dialogue = audio.lines.map(line => line.text).join('\n');
  if (containsContactDetails(dialogue) || context.subjects.some(subject => containsPossibleClinicalIdentifier(dialogue, subject.sensitivity)))
    throw new ApiError(400, 'Lời thoại có thể chứa định danh.');
  if(Boolean(context.audioLessonKeys)!==Boolean(target)||target&&!allowedAudioTarget(context,target))
    throw new ApiError(409,'Lượt âm thanh không thuộc đúng bài học.');
  const lessonId=target&&await plannedAudioLessonId(job.id,target);
  const expected = lessonId?await lessonAudioVariant(lessonId,audio,pair,variant):await audioVariant(audio,pair,variant);
  if (expected.hash !== hash) throw new ApiError(400, 'Mã âm thanh không khớp lời thoại và giọng.');
  const bytes = await readAudio(req, realtime);
  const durationMs = realtime ? pcmWavDurationMs(bytes) : openai ? aacDurationMs(bytes) : m4aDurationMs(bytes);
  if (!durationMs) throw new ApiError(415, 'Tệp âm thanh không hợp lệ.');
  await recheckLease();
  const key = audioObjectKey(hash,mime,lessonId);
  const managed = context.managedEngineListening && !context.goalAssignment;
  const digest = lessonId || managed || extended ? await audioByteDigest(bytes) : null;
  const readOriginal = async () => {
    const saved = await confirmedOriginalListeningVoice(db,bucket,hash,variant,lessonId);
    if (!saved || saved.byteDigest !== digest || saved.durationMs !== durationMs)
      throw new AudioStorageError('r2_object_unconfirmed');
    return {hash,durationMs:saved.durationMs};
  };
  const readScoped = async () => {
    const saved=await verifiedScopedAudioVersion(db,bucket,hash,lessonId!,variant);
    if(!saved){
      if(await db.prepare('SELECT 1 FROM audio_assets WHERE hash=?').bind(hash).first())
        throw new AudioStorageError('r2_object_unconfirmed');
      return null;
    }
    if(saved.object_key!==key||saved.duration_ms!==durationMs||saved.bytes!==bytes.byteLength||
        saved.byte_sha256!==digest||saved.origin_job_id!==job.id)
      throw new AudioStorageError('r2_object_unconfirmed');
    return {hash,durationMs:saved.duration_ms};
  };
  if(lessonId){
    const prior=await readScoped();
    if(prior)return extended?readOriginal():prior;
  }
  // A missing generation can still have saved readers. Never replace that
  // key during synthesis or treat the replacement as the original.
  if (extended && await db.prepare('SELECT 1 FROM audio_assets WHERE hash=?').bind(hash).first())
    return readOriginal();
  if(lessonId&&!await claimScopedAudioWrite(db,{hash,lessonId,jobId:job.id,key,at:now})){
    const prior=await readScoped();
    if(prior)return extended?readOriginal():prior;
    throw new AudioStorageError('r2_object_unconfirmed');
  }
  // R2's precondition also covers concurrent uploads from separate leases.
  let object;
  try {
    object = await createAudioObject(bucket, { kind: 'lesson', hash, mime, bytes, durationMs, lessonId });
  } catch {
    throw new AudioStorageError('r2_put_failed');
  }
  const wroteObject = !!object;
  if (!object) {
    if(lessonId){
      const prior=await readScoped();
      if(prior)return extended?readOriginal():prior;
      throw new AudioStorageError('r2_object_unconfirmed');
    }
    try {
      object = await bucket.head(key);
    } catch {
      throw new AudioStorageError('r2_head_failed');
    }
  }
  const storedDuration = Number(object?.customMetadata?.durationMs);
  if (!object || !Number.isSafeInteger(storedDuration) || storedDuration <= 0)
    throw new AudioStorageError('r2_object_unconfirmed');
  if (digest && (object.size !== bytes.byteLength || storedDuration !== durationMs ||
      (!extended && !wroteObject && !await verifyAudioBytes(bucket,key,bytes.byteLength,digest))))
    throw new AudioStorageError('r2_object_unconfirmed');
  if ((extended || lessonId) && (!object.version || object.key !== key)) throw new AudioStorageError('r2_object_unconfirmed');
  if (extended && !wroteObject) return readOriginal();
  if ((extended || lessonId) && !await readVerifiedAudioBytes(bucket,key,bytes.byteLength,digest!,object.version))
    throw new AudioStorageError('r2_object_unconfirmed');
  try {
    const asset = db.prepare(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9
      WHERE NOT EXISTS(SELECT 1 FROM audio_assets WHERE hash=?1 AND duration_ms=?5 AND bytes=?6)
      ON CONFLICT(hash) DO ${extended || lessonId ? 'NOTHING' : `UPDATE SET duration_ms=excluded.duration_ms,bytes=excluded.bytes
      WHERE audio_assets.duration_ms<>excluded.duration_ms OR audio_assets.bytes<>excluded.bytes`}`)
      .bind(hash, audio.lang, audio.rate, JSON.stringify(expected.voices), storedDuration, object.size, key, job.id, now.toISOString());
    if (digest) {
      await recheckLease();
      const receipt = db.prepare(`INSERT INTO audio_asset_digests(hash,byte_sha256) VALUES(?,?)
        ON CONFLICT(hash) DO NOTHING`).bind(hash,digest);
      const originalVoice = extended ? [db.prepare(`INSERT INTO listening_original_voices(
        hash,object_key,object_version,byte_sha256,bytes,voice_role,scope)
        SELECT a.hash,a.r2_key,?2,d.byte_sha256,a.bytes,?5,?6
        FROM audio_assets a JOIN audio_asset_digests d ON d.hash=a.hash
        WHERE a.hash=?1 AND a.r2_key=?3 AND d.byte_sha256=?4 AND a.bytes=?7 AND a.duration_ms=?8
        ON CONFLICT(hash) DO NOTHING`)
        .bind(hash,object.version,key,digest,variant,extendedListeningScope,object.size,storedDuration)] : [];
      const scopedVersion = lessonId ? [insertScopedAudioVersion(db,{hash,lesson_id:lessonId,
        object_key:key,object_version:object.version,byte_sha256:digest,bytes:object.size,
        voice_role:variant,origin_job_id:job.id})] : [];
      if (extended) {
        const guard = crypto.randomUUID();
        const stamp = new Date().toISOString();
        await db.batch([
          db.prepare(`INSERT INTO ai_apply_guards(token,valid) SELECT ?,EXISTS(SELECT 1 FROM ai_jobs
            WHERE id=? AND status='leased' AND lease_client_id=? AND lease_token_sha256=? AND context_hash=?
            AND apply_token IS NULL AND (${extendedListeningWriteSql})
            AND lease_expires_at>? AND expires_at>?)`)
            .bind(guard,job.id,job.lease_client_id,job.lease_token_sha256,job.context_hash,stamp,stamp),
          asset,receipt,...originalVoice,...scopedVersion,
          db.prepare('DELETE FROM ai_apply_guards WHERE token=?').bind(guard),
        ]);
      } else await db.batch([asset,receipt,...scopedVersion]);
    } else await asset.run();
  } catch {
    throw new AudioStorageError('audio_asset_write_failed');
  }
  if (lessonId) {
    const saved=await readScoped();
    if(!saved)throw new AudioStorageError('r2_object_unconfirmed');
    return extended?readOriginal():saved;
  }
  if (extended) return readOriginal();
  return { hash, durationMs: storedDuration };
}
