import { z } from 'zod/v4';
import { ApiError } from '../api-error.ts';
import { audioSpec } from '../contracts/lesson-package-v3.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { Job } from '../ai-jobs/context/common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../automation/privacy.ts';
import { audioByteDigest, verifyAudioBytes, type AudioReadBucket } from './content-receipt.ts';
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

const metadata = z.object({ audio: audioSpec, variant: z.enum(['f', 'm']) }).strict();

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
  const { audio, variant } = readMetadata(req);
  const context = JSON.parse(job.context_snapshot!) as PlanContext;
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
  const expected = await audioVariant(audio, pair, variant);
  if (expected.hash !== hash) throw new ApiError(400, 'Mã âm thanh không khớp lời thoại và giọng.');
  const bytes = await readAudio(req, realtime);
  const durationMs = realtime ? pcmWavDurationMs(bytes) : openai ? aacDurationMs(bytes) : m4aDurationMs(bytes);
  if (!durationMs) throw new ApiError(415, 'Tệp âm thanh không hợp lệ.');
  await recheckLease();
  const key = 'audio/' + hash + (realtime ? '.wav' : openai ? '.aac' : '.m4a');
  // R2's precondition also covers concurrent uploads from separate leases.
  let object;
  try {
    object = await bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType: mime },
      customMetadata: { durationMs: String(durationMs) },
    });
  } catch {
    throw new AudioStorageError('r2_put_failed');
  }
  const wroteObject = !!object;
  if (!object) {
    try {
      object = await bucket.head(key);
    } catch {
      throw new AudioStorageError('r2_head_failed');
    }
  }
  const storedDuration = Number(object?.customMetadata?.durationMs);
  if (!object || !Number.isSafeInteger(storedDuration) || storedDuration <= 0)
    throw new AudioStorageError('r2_object_unconfirmed');
  const managed = context.managedEngineListening && !context.goalAssignment;
  const digest = managed ? await audioByteDigest(bytes) : null;
  if (digest && (object.size !== bytes.byteLength || storedDuration !== durationMs ||
      (!wroteObject && !await verifyAudioBytes(bucket,key,bytes.byteLength,digest))))
    throw new AudioStorageError('r2_object_unconfirmed');
  try {
    const asset = db.prepare(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9
      WHERE NOT EXISTS(SELECT 1 FROM audio_assets WHERE hash=?1 AND duration_ms=?5 AND bytes=?6)
      ON CONFLICT(hash) DO UPDATE SET duration_ms=excluded.duration_ms,bytes=excluded.bytes
      WHERE audio_assets.duration_ms<>excluded.duration_ms OR audio_assets.bytes<>excluded.bytes`)
      .bind(hash, audio.lang, audio.rate, JSON.stringify(expected.voices), storedDuration, object.size, key, job.id, now.toISOString());
    if (digest) {
      await recheckLease();
      const receipt = db.prepare(`INSERT INTO audio_asset_digests(hash,byte_sha256) VALUES(?,?)
        ON CONFLICT(hash) DO NOTHING`).bind(hash,digest);
      await db.batch([asset,receipt]);
    } else await asset.run();
  } catch {
    throw new AudioStorageError('audio_asset_write_failed');
  }
  return { hash, durationMs: storedDuration };
}
