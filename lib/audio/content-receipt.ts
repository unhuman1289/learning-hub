import { AUDIO_HASH } from './hash.mjs';
import { MAX_PCM_WAV_BYTES } from './wav.ts';

export type AudioReadBucket = Pick<R2Bucket, 'head'> & Partial<Pick<R2Bucket, 'get'>>;

export async function audioByteDigest(bytes: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyAudioBytes(bucket: AudioReadBucket, key: string, size: number, expected: string) {
  if (!bucket.get || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PCM_WAV_BYTES || !AUDIO_HASH.test(expected))
    return false;
  const object = await bucket.get(key);
  if (!object) return false;
  if (object.key !== key || object.size !== size) {
    await object.body?.cancel();
    return false;
  }
  const bytes = await object.arrayBuffer();
  return bytes.byteLength === size && await audioByteDigest(bytes) === expected;
}
