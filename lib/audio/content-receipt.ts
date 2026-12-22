import { AUDIO_HASH } from './hash.mjs';
import { MAX_PCM_WAV_BYTES } from './wav.ts';

export type AudioReadBucket = Pick<R2Bucket, 'head'> & Partial<Pick<R2Bucket, 'get'>>;

export async function audioByteDigest(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function readVerifiedAudioBytes(bucket: Partial<Pick<R2Bucket,'get'>>, key: string, size: number, expected: string, version?: string) {
  if (!bucket.get || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PCM_WAV_BYTES || !AUDIO_HASH.test(expected))
    return null;
  const object = await bucket.get(key);
  if (!object) return null;
  if (object.key !== key || object.size !== size || (version !== undefined && object.version !== version)) {
    await object.body?.cancel();
    return null;
  }
  const bytes = await object.arrayBuffer();
  return bytes.byteLength === size && await audioByteDigest(bytes) === expected ? bytes : null;
}

export async function verifyAudioBytes(bucket: AudioReadBucket, key: string, size: number, expected: string) {
  return !!await readVerifiedAudioBytes(bucket,key,size,expected);
}
