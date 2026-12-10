import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { signValue } from '../lib/household.ts';
import { provisionPlan } from '../lib/qa/goal-bank-package.ts';
import { goalBankPublishRoute } from '../lib/qa/goal-bank-publish.ts';
import { bundleFixture, sha } from './fixtures/goal-bank-package.mjs';

const origin='https://hub.invalid';
const path='/api/admin/qa/goal-bank-publish';
const page='/qa/goal-bank-publish';
const bundleKey='qa/goal-listen-render-v1/bundle.json';
const mark='qa/goal-listen-publish-v1/reserved';
const now=Date.parse('2026-12-10T12:00:00Z');
const fixture=await bundleFixture();
const digest=sha(fixture);
const grant='goal-listen-publish-v1:2026-12-10T12:20:00Z:'+digest;
const secret='fixture-only-long-secret-for-management';
const env={HOUSEHOLD_GATE:'passphrase',PROFILE_COOKIE_SECRET:secret,GOAL_LISTEN_PUBLISH_GRANT:grant};
const manage='lh_manage='+await signValue(secret,String(now/1000+3600));
const house='lh_house='+await signValue(secret,'house:'+(Date.now()+3600_000));
const profile='lh_profile='+await signValue(secret,'synthetic-profile');
const pinQuery="SELECT 1 FROM household_settings WHERE id=1 AND manage_pin_sha256 <> ''";
const DB={prepare(sql){assert.equal(sql,pinQuery);return {bind:()=>({first:async()=>1})};}};
const req=(url=path,init={})=>new Request(origin+url,{method:'POST',headers:{Origin:origin,Cookie:manage},...init});
const putBundle=(bucket,bytes=fixture)=>bucket.put(bundleKey,bytes,{sha256:sha(bytes),httpMetadata:{contentType:'application/json'}});
const keys=async bucket=>(await bucket.list()).objects.map(x=>x.key).sort();

test('invalid management, no PIN, expired/wrong grant, query/POST body and clock cannot reach storage',async()=>{
  for (const [request,config,clock] of [
    [req(),{GOAL_LISTEN_PUBLISH_GRANT:undefined}],
    [req(),{GOAL_LISTEN_PUBLISH_GRANT:grant.replace('12:20','13:00')}],
    [req(),{GOAL_LISTEN_PUBLISH_GRANT:grant.replace('12:20','11:59')}],
    [req(),{DB:{prepare:()=>({bind:()=>({first:async()=>null})})}}],
    [req(path,{headers:{Origin:origin,Cookie:manage+'; '+profile}})],
    [req(path,{headers:{Origin:'https://other.invalid',Cookie:manage}})],
    [req(path,{headers:{Origin:origin,Cookie:'lh_manage=forged'}})],
    [req(path,{headers:{Origin:origin,Cookie:manage,'Transfer-Encoding':'chunked'}})],
    [req(path+'?noop')],
    [req(path,{body:'{}'})],
    [req(path,{method:'GET'})],
    [req(),{},()=>NaN],
  ]) {
    const runtime={...env,DB,...config,UPLOADS:{head:()=>assert.fail('unapproved R2 access')}};
    assert.equal((await goalBankPublishRoute(request,runtime,clock??(()=>now))).status,404);
  }
  let checks=0;
  assert.equal((await goalBankPublishRoute(req(),{...env,DB,UPLOADS:{head:()=>assert.fail('bad clock')}},
    ()=>checks++===0?now:-Infinity)).status,404);
});

test('one R2 reservation fences concurrent publishers; existing exact keys and ambiguous receipts are verified without updates',async t=>{
  const mf=new Miniflare({modules:true,script:'export default {fetch(){return new Response(null)}}',
    r2Buckets:['UPLOADS','CONFLICT','CHANGED','MALFORMED','RACE','EXPIRED','READY']});
  t.after(()=>mf.dispose());
  const bucket=await mf.getR2Bucket('UPLOADS');
  const plan=await provisionPlan(fixture,digest);
  await putBundle(bucket);
  const known=plan.assets[0];
  const prior=await bucket.put(known.r2Key,known.wav,{httpMetadata:{contentType:known.contentType}});
  const writes=[];
  const pinned={
    head:key=>bucket.head(key),get:(key,option)=>bucket.get(key,option),
    async put(key,value,option){
      assert.deepEqual(option.onlyIf,{etagDoesNotMatch:'*'});
      writes.push(key);
      const object=await bucket.put(key,value,option);
      if (key===plan.assets[1].r2Key && object) throw Error('lost receipt');
      return object;
    },
  };
  const runtime={...env,DB,UPLOADS:pinned};
  const go=()=>goalBankPublishRoute(req(),runtime,()=>now);
  const attempts=await Promise.all([go(),go(),go(),go()]);
  assert.ok(attempts.some(reply=>reply.status===200));
  assert.ok(attempts.every(reply=>[200,409].includes(reply.status)));
  assert.equal(writes.filter(x=>x.startsWith('audio/')).length,3);
  assert.ok(!writes.includes(known.r2Key));
  assert.equal((await bucket.head(known.r2Key)).version,prior.version);
  assert.deepEqual((await (await go()).json()),{state:'verified'});
  assert.deepEqual(await keys(bucket),[bundleKey,mark,...plan.assets.map(row=>row.r2Key)].sort());
  for(const a of plan.assets) assert.equal(sha(Buffer.from(await (await bucket.get(a.r2Key)).arrayBuffer())),a.byteSha256);

  const ready=await mf.getR2Bucket('READY');
  await putBundle(ready);
  for (const a of plan.assets)
    await ready.put(a.r2Key,a.wav,{httpMetadata:{contentType:a.contentType}});
  const readyRuntime={...env,DB,UPLOADS:ready};
  assert.deepEqual(await (await goalBankPublishRoute(req(),readyRuntime,()=>now)).json(),{state:'verified'});
  assert.ok(await ready.head(mark));
  await ready.delete(known.r2Key); // Fixture only: storage loss must not reopen an authorized once-only write.
  assert.equal((await goalBankPublishRoute(req(),readyRuntime,()=>now)).status,409);
  assert.equal(await ready.head(known.r2Key),null);

  for (const name of ['CONFLICT','CHANGED','MALFORMED','RACE','EXPIRED']) {
    const b=await mf.getR2Bucket(name);
    const malformed=name==='MALFORMED'?await bundleFixture(f=>Object.assign(f.variants[0],{variant:['f'],voices:{a:'cedar',b:'marin'}})):fixture;
    await putBundle(b,malformed);
    if(name==='CONFLICT') await b.put(known.r2Key,Buffer.alloc(known.size,0),{httpMetadata:{contentType:known.contentType}});
    let tick=now;
    const intercept={
      head:(key)=>b.head(key),
      get:async(key,opt)=>{
        if (name==='CHANGED' && key===bundleKey) return null;
        return b.get(key,opt);
      },
      put:async(key,value,opt)=>{
        if(name==='RACE' && key===known.r2Key)
          await b.put(key,Buffer.alloc(known.size,0),{httpMetadata:{contentType:known.contentType}});
        if(name==='EXPIRED' && key===mark) tick=NaN;
        return b.put(key,value,opt);
      },
    };
    const alt={...env,DB,UPLOADS:intercept,GOAL_LISTEN_PUBLISH_GRANT:grant.replace(digest,sha(malformed))};
    const reply=await goalBankPublishRoute(req(),alt,()=>tick);
    assert.equal(reply.status,name==='MALFORMED'?503:name==='EXPIRED'?404:409,name);
    assert.deepEqual(await keys(b),[bundleKey,
      ...(['RACE','EXPIRED'].includes(name)?[mark]:[]),
      ...(['RACE','CONFLICT'].includes(name)?[known.r2Key]:[]),
    ].sort(),name);
    if (name==='RACE'||name==='CONFLICT') assert.equal(sha(Buffer.from(await (await b.get(known.r2Key)).arrayBuffer())),sha(Buffer.alloc(known.size,0)));
  }
});

test('actual Workerd household gate and signed-only UI publish registered-format keys privately',async t=>{
  const worker=await build({stdin:{resolveDir:new URL('..',import.meta.url).pathname,loader:'ts',contents:`
    import {householdGuard} from './lib/household.ts';
    import {goalBankPublishRoute} from './lib/qa/goal-bank-publish.ts';
    export default {async fetch(req,env){return await householdGuard(req,env) ??
      await goalBankPublishRoute(req,env,()=>${now}) ?? new Response(null,{status:404}); }};
  `},bundle:true,format:'esm',write:false,platform:'neutral',mainFields:['module','main'],
    external:['node:buffer','node:crypto']});
  const mf=new Miniflare({modules:true,script:worker.outputFiles[0].text,compatibilityDate:'2026-05-15',
    compatibilityFlags:['nodejs_compat'],bindings:env,d1Databases:['DB'],r2Buckets:['UPLOADS']});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  await db.exec("CREATE TABLE household_settings (id INTEGER PRIMARY KEY, manage_pin_sha256 TEXT);");
  await db.exec("INSERT INTO household_settings VALUES (1, 'fixture-pin');");
  const bucket=await mf.getR2Bucket('UPLOADS');
  await putBundle(bucket);
  const headers={Cookie:house+'; '+manage,Origin:origin};
  const view=await mf.dispatchFetch(origin+page,{headers});
  assert.equal(view.status,200);
  assert.match(await view.text(),/Lưu bốn bản âm thanh/);
  assert.deepEqual(await keys(bucket),[bundleKey]);
  assert.equal((await mf.dispatchFetch(origin+path,{method:'POST',headers:{...headers,Cookie:headers.Cookie+'; '+profile}})).status,404);
  assert.deepEqual(await (await mf.dispatchFetch(origin+path,{headers,method:'POST'})).json(),{state:'verified'});
  const contents=await keys(bucket);
  assert.equal(contents.length,6);
  assert.equal((await mf.dispatchFetch(origin+'/'+contents[0],{headers})).status,404);
});
