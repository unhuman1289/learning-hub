/** Offline plan only: verifies one immutable QA bundle and prepares no-overwrite publication data. */
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GoalBankBundleCap, isGoalBankDigest, provisionPlan } from '../lib/qa/goal-bank-package.ts';

export { provisionPlan };

const requireThat = (ok, message) => { if (!ok) throw Error(message); };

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
  requireThat(path && destination && isGoalBankDigest(expectedSha) && !rest.length,
    'Usage: node --experimental-strip-types scripts/goal-listen-provision-plan.mjs BUNDLE EXPECTED_SHA256 NEW_DIR');
  const info = await stat(path);
  requireThat(info.isFile() && info.size > 0 && info.size <= GoalBankBundleCap, 'Unexpected bundle file size.');
  const plan = await provisionPlan(await readFile(path),expectedSha);
  const { register,verify } = registrationSql(plan);
  await mkdir(destination,{mode:0o700});
  const save = (name,data) => writeFile(join(destination,name),data,{flag:'wx',mode:0o600});
  for (const item of plan.assets) await save(item.file,item.wav);
  await save('candidate-manifest.json',JSON.stringify(plan.manifest,null,2)+'\n');
  await save('candidate-objects.json',JSON.stringify({ approval:'PENDING_CONTENT_AND_PUBLICATION_APPROVAL',
    bundleSha256:plan.bundleSha256,assets:plan.assets.map(asset=>{const metadata={...asset}; delete metadata.wav; return metadata;}) },null,2)+'\n');
  await save('register-only-after-r2-verification.sql',register);
  await save('read-only-d1-proof.sql',verify);
  console.info('Offline candidate only: four WAVs, manifest sketch and SQL. No credentials, uploads or DB writes.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
