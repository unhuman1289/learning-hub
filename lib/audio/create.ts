import { AUDIO_HASH } from './hash.mjs';
import type { GoalBankPublicationAsset } from '../qa/goal-bank-package.ts';
import type { ListeningCustodyReceipt } from './listening-export-custody.ts';
import { canonical } from '../ai-jobs/context/common.ts';

type Destination = Pick<R2Bucket, 'put'>;
type AudioCreate =
  | { kind: 'lesson'; hash: string; mime: 'audio/wav'|'audio/aac'|'audio/mp4'; durationMs: number; bytes: ArrayBuffer }
  | { kind: 'archiveVoice'; key: string; bytes: ArrayBuffer }
  | { kind: 'archiveReceipt'; key: string; record: ListeningCustodyReceipt }
  | { kind: 'previewReservation'; key: string }
  | { kind: 'previewVoice'; key: string; bytes: ArrayBuffer; durationMs: number }
  | { kind: 'renderReservation' }
  | { kind: 'renderBundle'; bytes: Uint8Array<ArrayBuffer>; digest: string; variants: number; responses: number }
  | { kind: 'publishReservation'; digest: string }
  | { kind: 'publishVoice'; asset: GoalBankPublicationAsset };

// These are transport observations only. Callers still verify content, lease,
// linkage and any original-version receipt before reporting business success.
export type AudioCreateResult =
  | { state: 'created'; object: R2Object }
  | { state: 'existing'; object: null }
  | { state: 'unconfirmed'; cause: unknown };

const wav = { contentType: 'audio/wav' };
const json = { contentType: 'application/json' };
const invalid = () => Error('Audio creation unconfirmed');

function destination(input: AudioCreate): {
  key: string; body: string | ArrayBuffer | Uint8Array<ArrayBuffer>;
  options?: Pick<R2PutOptions, 'httpMetadata'|'customMetadata'|'sha256'>;
} {
  switch (input.kind) {
    case 'lesson': {
      if (!AUDIO_HASH.test(input.hash)) throw invalid();
      const extension = { 'audio/wav':'wav', 'audio/aac':'aac', 'audio/mp4':'m4a' }[input.mime];
      return { key: `audio/${input.hash}.${extension}`, body: input.bytes, options: {
        httpMetadata: { contentType: input.mime }, customMetadata: { durationMs: String(input.durationMs) },
      }};
    }
    case 'archiveVoice':
      if (!/^listening-custody\/v1\/[^/]+\/[^/]+\/voices\/[^/]+\/[a-f0-9]{64}\.wav$/.test(input.key)) throw invalid();
      return { key: input.key, body: input.bytes, options: { httpMetadata: wav } };
    case 'archiveReceipt':
      if (!/^listening-custody\/v1\/[^/]+\/[^/]+\/exports\/[^/]+\/[a-f0-9]{64}\.json$/.test(input.key)) throw invalid();
      return { key: input.key, body: canonical(input.record), options: { httpMetadata: json } };
    case 'previewReservation':
      if (!/^qa\/(de-listen-v1\/[a-f0-9]{64}\.wav|zh-listen-v1\/[fm])\.reserve$/.test(input.key)) throw invalid();
      return { key: input.key, body: '1' };
    case 'previewVoice':
      if (!/^qa\/(de|zh)-listen-v1\/[a-f0-9]{64}\.wav$/.test(input.key)) throw invalid();
      return { key: input.key, body: input.bytes, options: {
        httpMetadata: wav, customMetadata: { durationMs: String(input.durationMs) },
      }};
    case 'renderReservation':
      return { key: 'qa/goal-listen-render-v1/reserved', body: '1' };
    case 'renderBundle':
      return { key: 'qa/goal-listen-render-v1/bundle.json', body: input.bytes, options: {
        sha256: input.digest, httpMetadata: json, customMetadata: { version: 'goal-listen-render-v1',
          variants: String(input.variants), responses: String(input.responses) },
      }};
    case 'publishReservation':
      if (!AUDIO_HASH.test(input.digest)) throw invalid();
      return { key: 'qa/goal-listen-publish-v1/reserved', body: input.digest };
    case 'publishVoice': {
      const { hash, r2Key, wav: body, byteSha256, contentType } = input.asset;
      if (!AUDIO_HASH.test(hash) || r2Key !== `audio/${hash}.wav`) throw invalid();
      return { key: r2Key, body, options: { sha256: byteSha256, httpMetadata: { contentType } } };
    }
  }
}

export async function createAudio(bucket: Destination, input: AudioCreate): Promise<AudioCreateResult> {
  const { key, body, options } = destination(input);
  try {
    const object = await bucket.put(key, body, { ...options, onlyIf: { etagDoesNotMatch: '*' } });
    if (object === null) return { state: 'existing', object };
    const size = typeof body === 'string' ? new TextEncoder().encode(body).length : body.byteLength;
    if (object.key !== key || object.size !== size || !object.version)
      return { state: 'unconfirmed', cause: invalid() };
    return { state: 'created', object };
  } catch (cause) {
    return { state: 'unconfirmed', cause };
  }
}

// Keep each existing caller's error handling and pre-existing-object checks.
export async function createAudioObject(bucket: Destination, input: AudioCreate) {
  const result = await createAudio(bucket, input);
  if (result.state === 'unconfirmed') throw result.cause;
  return result.object;
}
