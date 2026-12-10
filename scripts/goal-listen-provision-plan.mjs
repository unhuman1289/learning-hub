/** Offline plan only: verifies one immutable QA bundle and prepares no-overwrite publication data. */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonical } from '../lib/ai-jobs/context/common.ts';
import { goalListenBank } from '../lib/audio/goal-listen-bank.ts';
import { goalListenAssetVoices } from '../lib/audio/goal-listen-assets.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { OPENAI_REALTIME_SPEECH_MODEL } from '../lib/audio/openai-voices.ts';
import { pcmWavDurationMs, PCM_WAV_HEADER_BYTES } from '../lib/audio/wav.ts';

const BundleCap = 11 * 1024 * 1024;
const VariantCap = PCM_WAV_HEADER_BYTES + 48_000 * 4 * 10;
const slots = ['de-bakery-v1:f','de-bakery-v1:m','zh-cafe-v1:f','zh-cafe-v1:m'];
const sha256 = value => createHash('sha256').update(value).digest('hex');
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const requireThat = (ok, message) => { if (!ok) throw Error(message); };

export async function provisionPlan(bytes, expectedSha) {
  requireThat(bytes.length > 0 && bytes.length <= BundleCap && isSha(expectedSha) && sha256(bytes) === expectedSha,
    'Immutable bundle size or SHA-256 mismatch.');
  const bundle = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  requireThat(bundle?.version === 'goal-listen-render-v1' && bundle.model === OPENAI_REALTIME_SPEECH_MODEL &&
    bundle.sampleRateHz === 24_000 && bundle.channels === 1 && bundle.bitDepth === 16 && bundle.responses === 16 &&
    Array.isArray(bundle.variants) && bundle.variants.length === slots.length, 'Unexpected fixed bundle.');
  const manifest = { version:1, entries:{} };
  const assets = [];
  for (const [index, raw] of bundle.variants.entries()) {
    requireThat(raw?.entry + ':' + raw?.variant === slots[index],'Unexpected fixed bundle slot.');
    const entry = goalListenBank.find(item => item.id === raw.entry);
    requireThat(entry && sha256(canonical(entry.audio)) === raw.entrySha256 && raw.entrySha256 === entry.sha256 &&
      raw.locale === entry.audio.lang && raw.rate === entry.audio.rate &&
      raw.voices?.a === (raw.variant === 'f' ? 'marin' : 'cedar') &&
      raw.voices?.b === (raw.variant === 'f' ? 'cedar' : 'marin'), 'Audio recipe has changed.');
    requireThat(typeof raw.wavBase64 === 'string' && raw.wavBase64.length <= Math.ceil(VariantCap/3)*4,'Invalid WAV encoding length.');
    const wav = Buffer.from(raw.wavBase64,'base64');
    requireThat(wav.length > PCM_WAV_HEADER_BYTES && wav.length <= VariantCap && wav.length === raw.bytes &&
      wav.toString('base64') === raw.wavBase64 && isSha(raw.sha256) && sha256(wav) === raw.sha256 &&
      !assets.some(asset => asset.byteSha256 === raw.sha256), 'Mismatched or non-distinct WAV bytes.');
    const durationMs = pcmWavDurationMs(wav);
    requireThat(durationMs > 0 && durationMs === raw.durationMs, 'Malformed fixed WAV.');
    const { hash,voices } = await audioVariant(entry.audio,goalListenAssetVoices,raw.variant);
    (manifest.entries[entry.id] ??= {})[raw.variant] = raw.sha256;
    assets.push({entry:entry.id,variant:raw.variant,file:entry.id+'-'+raw.variant+'.wav',byteSha256:raw.sha256,
      hash, r2Key:'audio/'+hash+'.wav', voiceOrder:voices, lang:raw.locale, rate:raw.rate,
      size:wav.length, durationMs, contentType:'audio/wav', wav});
  }
  return { bundleSha256:expectedSha, manifest, assets };
}

export function registrationSql(plan) {
  const { assets, bundleSha256 } = plan;
  const quote = value => "'" + String(value).replaceAll("'","''") + "'";
  const values = assets.map(a=>[a.hash,a.r2Key,a.lang,a.rate,JSON.stringify(a.voiceOrder),a.size,a.durationMs]
    .map(v=>typeof v==='number'?v:quote(v)).join(',')).map(v=>'('+v+')').join(',\n  ');
  const cte = `WITH expected(hash,r2_key,lang,rate,voices,bytes,duration_ms) AS (VALUES\n  ${values}\n)`;
  const matching = `a.hash=e.hash AND a.r2_key=e.r2_key AND a.lang=e.lang AND a.rate=e.rate
  AND a.voices=e.voices AND a.bytes=e.bytes AND a.duration_ms=e.duration_ms`;
  const conflicts = `FROM expected e JOIN audio_assets a ON (a.hash=e.hash OR a.r2_key=e.r2_key) WHERE NOT (${matching})`;
  const verify = `${cte}
SELECT (SELECT count(*) FROM expected e JOIN audio_assets a ON (${matching})) AS matched,
       (SELECT count(*) ${conflicts}) AS conflicts;
`;
  // One SQLite write statement is atomic. No matching bytes can be inferred from D1 alone;
  // the operator must first verify all four objects with byte digests independently.
  const register = `${cte}
INSERT INTO audio_assets(hash,r2_key,lang,rate,voices,bytes,duration_ms,created_job_id,created_at)
SELECT e.hash,e.r2_key,e.lang,e.rate,e.voices,e.bytes,e.duration_ms,
       ${quote('goal-listen-render-v1:'+bundleSha256)},strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM expected e
WHERE NOT EXISTS (SELECT 1 ${conflicts})
  AND NOT EXISTS (SELECT 1 FROM audio_assets prior WHERE prior.hash=e.hash);
`;
  return { register,verify };
}

async function main() {
  const [path,expectedSha,destination,...rest] = process.argv.slice(2);
  requireThat(path && destination && isSha(expectedSha) && !rest.length,
    'Usage: node --experimental-strip-types scripts/goal-listen-provision-plan.mjs BUNDLE EXPECTED_SHA256 NEW_DIR');
  const info = await stat(path);
  requireThat(info.isFile() && info.size > 0 && info.size <= BundleCap, 'Unexpected bundle file size.');
  const plan = await provisionPlan(await readFile(path),expectedSha);
  const { register,verify } = registrationSql(plan);
  await mkdir(destination,{mode:0o700});
  const save = (name,data) => writeFile(join(destination,name),data,{flag:'wx',mode:0o600});
  for (const item of plan.assets) await save(item.file,item.wav);
  await save('candidate-manifest.json',JSON.stringify(plan.manifest,null,2)+'\n');
  await save('candidate-objects.json',JSON.stringify({ approval:'PENDING_CONTENT_AND_PUBLICATION_APPROVAL',
    bundleSha256:plan.bundleSha256,assets:plan.assets.map(({wav:_,...metadata})=>metadata) },null,2)+'\n');
  await save('register-only-after-r2-verification.sql',register);
  await save('read-only-d1-proof.sql',verify);
  console.info('Offline candidate only: four WAVs, manifest sketch and SQL. No credentials, uploads or DB writes.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
