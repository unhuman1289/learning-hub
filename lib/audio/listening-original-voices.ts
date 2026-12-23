import {audioObjectKey} from './lesson-key.mjs';
import type { EvidenceDb } from '../evidence/submit.ts';
import { readVerifiedAudioBytes, type AudioReadBucket } from './content-receipt.ts';

export const extendedListeningScope = 'lesson-listening-extended';
export type OriginalListeningVoice = {
  hash: string;
  object_key: string;
  object_version: string;
  byte_sha256: string;
  bytes: number;
  voice_role: 'f' | 'm';
  scope: typeof extendedListeningScope;
};

export async function confirmedOriginalListeningVoice(
  db: EvidenceDb, bucket: AudioReadBucket, hash: string, role: 'f' | 'm', lessonId?:string,
) {
  const row = await db.prepare(`SELECT v.*,a.duration_ms,a.lang,a.rate,a.voices,a.created_job_id,a.created_at FROM listening_original_voices v
    JOIN audio_assets a ON a.hash=v.hash AND a.r2_key=v.object_key AND a.bytes=v.bytes
    JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
    WHERE v.hash=? AND v.voice_role=? AND v.scope=?`)
    .bind(hash, role, extendedListeningScope).first<VerifiedVoice>();
  return row && row.object_key === audioObjectKey(hash,'audio/wav',lessonId) && await readVerifiedAudioBytes(bucket,row.object_key,row.bytes,row.byte_sha256,row.object_version)
    ? {row,hash, durationMs:row.duration_ms, byteDigest:row.byte_sha256} : null;
}

type VerifiedVoice = OriginalListeningVoice & {
  duration_ms:number; lang:string; rate:number; voices:string; created_job_id:string; created_at:string;
};
export type OriginalSet = Map<string, VerifiedVoice>;

// One bound JSON parameter regardless of the number of items. Match the exact
// rows read alongside the verified bytes, including both roles and provenance.
export const originalsCurrentSql = `NOT EXISTS (
  SELECT 1 FROM json_each(?) e WHERE NOT EXISTS (
    SELECT 1 FROM listening_original_voices v
    JOIN audio_assets a ON a.hash=v.hash AND a.r2_key=v.object_key AND a.bytes=v.bytes
    JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
    WHERE v.hash=json_extract(e.value,'$.hash')
      AND v.object_key=json_extract(e.value,'$.object_key')
      AND v.object_version=json_extract(e.value,'$.object_version')
      AND v.byte_sha256=json_extract(e.value,'$.byte_sha256')
      AND v.bytes=json_extract(e.value,'$.bytes')
      AND v.voice_role=json_extract(e.value,'$.voice_role')
      AND v.scope=json_extract(e.value,'$.scope')
      AND a.duration_ms=json_extract(e.value,'$.duration_ms')
      AND a.lang=json_extract(e.value,'$.lang') AND a.rate=json_extract(e.value,'$.rate')
      AND a.voices=json_extract(e.value,'$.voices')
      AND a.created_job_id=json_extract(e.value,'$.created_job_id')
      AND a.created_at=json_extract(e.value,'$.created_at')
  )
)`;

// Supported writers only create absent objects. HEAD narrows the window for
// detecting operational drift, but cannot serialize external mutations with D1.
export async function originalsPresent(bucket: AudioReadBucket | undefined, originals: OriginalSet) {
  if (!bucket || originals.size < 2) return false;
  for (const row of originals.values()) {
    const object = await bucket.head(row.object_key);
    if (!object || object.key !== row.object_key || object.size !== row.bytes || object.version !== row.object_version)
      return false;
  }
  return true;
}
