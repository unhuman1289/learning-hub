import { test } from 'node:test';
import assert from 'node:assert/strict';
import { provisionPlan, registrationSql } from '../scripts/goal-listen-provision-plan.mjs';
import { bundleFixture as data, sha } from './fixtures/goal-bank-package.mjs';
import { memoryDb } from './d1-adapter.mjs';

test('offline plan derives exactly the four fixed normal keys; rechecks bytes and bundle checksum',async()=>{
  const bytes=await data();
  const plan=await provisionPlan(bytes,sha(bytes));
  assert.deepEqual(Object.keys(plan.manifest.entries),['de-bakery-v1','zh-cafe-v1']);
  assert.equal(new Set(plan.assets.map(x=>x.r2Key)).size,4);
  assert.ok(plan.assets.every(x=>x.r2Key==='audio/'+x.hash+'.wav' && x.durationMs===1000 && x.contentType==='audio/wav'));
  await assert.rejects(provisionPlan(bytes,'0'.repeat(64)),/bundle size or SHA/);
  for (const change of [
    f=>f.variants.pop(),
    f=>f.variants[0].entry='de-bus-stop-v1',
    f=>f.variants[0].locale='zh-CN',
    f=>f.variants[0].voices.a='cedar',
    f=>Object.assign(f.variants[0],{variant:['f'],voices:{a:'cedar',b:'marin'}}),
    f=>f.variants[0].wavBase64+='=',
    f=>Object.assign(f.variants[1],{wavBase64:f.variants[0].wavBase64,sha256:f.variants[0].sha256}),
  ]) {
    const broken=await data(change);
    await assert.rejects(provisionPlan(broken,sha(broken)));
  }
});

test('registration is one all-or-none write, safe replay, and never overwrites a conflicting key or recipe',async t=>{
  const bytes=await data();
  const plan=await provisionPlan(bytes,sha(bytes));
  const {register,verify}=registrationSql(plan);
  for (const kind of ['none','conflicting-hash','conflicting-key','partial-identical']) {
    const db=memoryDb();
    t.after(()=>db.sqlite.close());
    const [first]=plan.assets;
    if (kind!=='none') db.sqlite.prepare(`
      INSERT INTO audio_assets(hash,r2_key,lang,rate,voices,bytes,duration_ms,created_job_id,created_at)
      VALUES(?,?,?,?,?,?,?,'keep-this-row','fixture')`).run(
      kind==='conflicting-key'?'other':first.hash, first.r2Key,first.lang,first.rate,JSON.stringify(first.voiceOrder),
      kind==='conflicting-hash'? first.size+1:first.size,first.durationMs);
    const existing = db.sqlite.prepare("SELECT * FROM audio_assets WHERE created_job_id='keep-this-row'").get();
    const conflict = kind.startsWith('conflicting');
    assert.equal(Number(db.sqlite.prepare(register).run().changes), conflict?0:kind==='partial-identical'?3:4);
    assert.deepEqual({...db.sqlite.prepare(verify).get()}, conflict ? {matched:0,conflicts:1} : {matched:4,conflicts:0});
    assert.equal(Number(db.sqlite.prepare(register).run().changes),0);
    assert.deepEqual(db.sqlite.prepare("SELECT * FROM audio_assets WHERE created_job_id='keep-this-row'").get(),existing);
  }
});
