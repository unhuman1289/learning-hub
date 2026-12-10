import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonical } from '../ai-jobs/context/common.ts';
import { goalListenBank } from '../audio/goal-listen-bank.ts';
import { goalListenAssetVoices } from '../audio/goal-listen-assets.ts';
import { audioVariant } from '../audio/hash.mjs';
import { OPENAI_REALTIME_SPEECH_MODEL } from '../audio/openai-voices.ts';
import { pcmWavDurationMs, PCM_WAV_HEADER_BYTES } from '../audio/wav.ts';

export const GoalBankBundleCap = 11 * 1024 * 1024;
const variantCap = PCM_WAV_HEADER_BYTES + 48_000 * 4 * 10;
const hex = /^[a-f0-9]{64}$/;
export const goalBankSha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
export const isGoalBankDigest = (value: unknown): value is string => typeof value === 'string' && hex.test(value);
const voice = z.enum(['marin','cedar']);
const schema = z.object({
  version:z.literal('goal-listen-render-v1'),model:z.literal(OPENAI_REALTIME_SPEECH_MODEL),
  sampleRateHz:z.literal(24_000),channels:z.literal(1),bitDepth:z.literal(16),responses:z.literal(16),
  variants:z.array(z.object({
    entry:z.enum(['de-bakery-v1','zh-cafe-v1']),variant:z.enum(['f','m']),
    entrySha256:z.string().regex(hex),sha256:z.string().regex(hex),
    locale:z.enum(['de-DE','zh-CN']),rate:z.literal(0.8),voices:z.object({a:voice,b:voice}).strict(),
    durationMs:z.number().int().positive().max(40_000),bytes:z.number().int().min(PCM_WAV_HEADER_BYTES+1).max(variantCap),
    wavBase64:z.string().min(1).max(Math.ceil(variantCap/3)*4),
  }).strict()).length(4),
}).strict();

export type GoalBankPublicationAsset = {
  entry:'de-bakery-v1'|'zh-cafe-v1'; variant:'f'|'m'; file:string; byteSha256:string; hash:string; r2Key:string;
  voiceOrder:string[]; lang:'de-DE'|'zh-CN'; rate:0.8; size:number; durationMs:number; contentType:'audio/wav';
  wav:Buffer<ArrayBuffer>;
};

export async function provisionPlan(bytes: Uint8Array, expectedSha: string) {
  if (!bytes.length || bytes.length > GoalBankBundleCap || !isGoalBankDigest(expectedSha) ||
      goalBankSha(bytes) !== expectedSha) throw Error('Immutable bundle size or SHA-256 mismatch.');
  const bundle = schema.safeParse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
  if (!bundle.success) throw Error('Unexpected fixed bundle.');
  const manifest = { version:1, entries:{} as Record<string,Partial<Record<'f'|'m',string>>> };
  const assets:GoalBankPublicationAsset[] = [];
  for (const [index, raw] of bundle.data.variants.entries()) {
    const expectedEntry = index < 2 ? 'de-bakery-v1' : 'zh-cafe-v1';
    const expectedVariant = index % 2 === 0 ? 'f' : 'm';
    if (raw.entry !== expectedEntry || raw.variant !== expectedVariant) throw Error('Unexpected fixed bundle slot.');
    const entry = goalListenBank.find(item => item.id === expectedEntry);
    if (!entry || goalBankSha(canonical(entry.audio)) !== raw.entrySha256 || raw.entrySha256 !== entry.sha256 ||
        raw.locale !== entry.audio.lang || raw.rate !== entry.audio.rate ||
        raw.voices.a !== (expectedVariant === 'f' ? 'marin' : 'cedar') ||
        raw.voices.b !== (expectedVariant === 'f' ? 'cedar' : 'marin')) throw Error('Audio recipe has changed.');

    const wav = Buffer.from(raw.wavBase64,'base64');
    if (wav.length !== raw.bytes || wav.toString('base64') !== raw.wavBase64 || goalBankSha(wav) !== raw.sha256 ||
        assets.some(asset => asset.byteSha256 === raw.sha256)) throw Error('Mismatched or non-distinct WAV bytes.');
    const durationMs = pcmWavDurationMs(wav.buffer.slice(wav.byteOffset,wav.byteOffset+wav.byteLength));
    if (!durationMs || durationMs !== raw.durationMs) throw Error('Malformed fixed WAV.');
    const { hash,voices } = await audioVariant(entry.audio,goalListenAssetVoices,expectedVariant);
    (manifest.entries[entry.id] ??= {})[expectedVariant] = raw.sha256;
    assets.push({entry:expectedEntry,variant:expectedVariant,file:entry.id+'-'+expectedVariant+'.wav',byteSha256:raw.sha256,
      hash, r2Key:'audio/'+hash+'.wav', voiceOrder:voices, lang:raw.locale, rate:raw.rate,
      size:wav.length, durationMs, contentType:'audio/wav', wav});
  }
  return { bundleSha256:expectedSha, manifest, assets };
}
export type GoalBankPackage = Awaited<ReturnType<typeof provisionPlan>>;
