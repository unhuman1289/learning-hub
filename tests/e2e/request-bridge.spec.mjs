import { test, expect } from '@playwright/test';
import { Miniflare } from 'miniflare';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fakeResult } from '../../scripts/fake-runner.mjs';
import { memoryDb } from '../d1-adapter.mjs';

const previous = '8553a5fe01d711adef14e28aa67d5d70b3b8cdc0';
const baseline = process.env.LH_AUTHORING_BASELINE;
const adult = 'demo-adult';
const admin = 'demo-admin';
const localKey='s'.repeat(40);
const digest=value=>createHash('sha256').update(value).digest('hex');
const passphrase = 'synthetic authoring household';
const book = n => 'sub_'+String(n).padStart(20,'1');
const noUpstream = () => new Response(null,{status:503});

function worker(name, dist, root, commit) {
  const built = join(root,name);
  cpSync(dist,built,{recursive:true});
  const dir = join(built,'server');
  const config = JSON.parse(readFileSync(join(dir,'wrangler.json'),'utf8'));
  const files = readdirSync(dir,{recursive:true}).filter(file=>file.endsWith('.js'));
  return {
    name, modulesRoot:dir,
    modules:[config.main,...files.filter(file=>file!==config.main)].map(file=>({type:'ESModule',path:join(dir,file)})),
    compatibilityDate:config.compatibility_date, compatibilityFlags:config.compatibility_flags,
    bindings:{...config.vars, APP_COMMIT:commit, APP_ENV:'production', ENVIRONMENT:'production', HOUSEHOLD_GATE:'passphrase',
      ...(name.startsWith('callback-') ? {APP_ENV:'local',ENVIRONMENT:'local',AUTOMATION_CLIENTS:JSON.stringify([
        {id:'fixture',keySha256:digest(localKey),accessClientId:'test-only',scopes:['jobs:plan'],purposes:['request'],triggers:['on_demand','deferred']},
      ])}:{}),
      HOUSEHOLD_PASSPHRASE_SHA256:createHash('sha256').update(passphrase).digest('hex'),
      PROFILE_COOKIE_SECRET:'synthetic shared cookie secret for version swap',
      HOUSEHOLD_LEGACY_PROFILE_IDS:'demo-admin,demo-adult,demo-ech',
      OPENAI_ENABLED:name.startsWith('callback-') ? 'false' : 'true'},
    durableObjects:{SPEAKING_ROOM:'SpeakingCallRoom'},
    assets:{directory:join(built,'client'),binding:'ASSETS'},
    d1Databases:{DB:'synthetic-authoring-swap'},
    r2Buckets:{UPLOADS:'synthetic-authoring-audio',BUCKET:'synthetic-authoring-backup'},
    outboundService:noUpstream,
  };
}

test('same keyed request survives a lost reply, rollback, duplicate POST and result replay',async ({page})=>{
  expect(execFileSync('git',['-C',baseline,'rev-parse','HEAD'],{encoding:'utf8'}).trim()).toBe(previous);
  expect(execFileSync('git',['-C',baseline,'status','--porcelain'],{encoding:'utf8'}).trim()).toBe('');
  const root=mkdtempSync(join(tmpdir(),'lh-request-'));
  const prior=memoryDb({through:'0080'});
  const commit=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  let active='candidate';
  const mf=new Miniflare({workers:[
    worker('previous',join(baseline,'dist'),root,previous),
    worker('candidate',resolve('dist'),root,commit),
    worker('callback-old',join(baseline,'dist'),root,previous),
    worker('callback-new',resolve('dist'),root,commit),
  ]});
  const handlers={candidate:await mf.getWorker('candidate'),previous:await mf.getWorker('previous')};
  const server = createServer(async (req,res)=>{
    try {
      const origin = 'http://127.0.0.1:'+server.address().port;
      // Direct Miniflare worker handles bypass the asset router. Serve only this
      // version's compiled scripts and styles so the real form hydrates.
      const path = new URL(req.url,origin).pathname;
      if(['/sw.js','/offline.html','/offline.js','/manifest.webmanifest','/favicon.svg'].includes(path)){
        const bytes=readFileSync(join(root,active,'client',path));
        res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':'text/plain'}).end(bytes);
        return;
      }
      if (/^\/_next\/static\/(chunks|css)\/[\w.-]+\.(js|css)$/.test(path)) {
        const bytes=readFileSync(join(root,active,'client',path));
        res.writeHead(200,{'Content-Type':path.endsWith('.js')?'text/javascript':'text/css'}).end(bytes);
        return;
      }
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const response = await handlers[active].fetch(origin+req.url,{method:req.method,headers:req.headers,redirect:'manual',
        ...(body.length ? {body:Buffer.concat(body)} : {})});
      for (const [name,value] of response.headers) if(name!=='set-cookie') res.setHeader(name,value);
      res.setHeader('Set-Cookie',response.headers.getSetCookie());
      res.writeHead(response.status).end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  try {
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const origin = 'http://127.0.0.1:'+server.address().port;
    const db = await mf.getD1Database('DB','previous');
    const schema = prior.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
      ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
    await db.batch(schema.map(row=>db.prepare(row.sql)));
    for (const id of [adult,admin,'demo-ech']) await db.prepare(`INSERT INTO user(id,name,email,role,status,updated_at)
      VALUES(?,?,?,?, 'active',1)`).bind(id,id,`${id}@example.test`,'learner').run();
    const addBook = n => db.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at)
      VALUES(?,?,?,'skill','active','Ôn số học',?,'t','t')`).bind(book(n),adult,'Sổ soạn thử '+n,adult).run();
    await addBook(1);
    const post = (context,path,data,profile) => context.request.post(origin+path,{
      headers:{origin,...(profile ? {'X-LH-Profile':profile} : {})},data,
    });
    const select = (context,id) => post(context,'/api/profiles',{action:'select',id});
    const enter = context => context.request.post(origin+'/api/household',{
      headers:{origin},form:{passphrase},maxRedirects:0,
    });
    expect((await select(page,adult)).status()).toBe(401);
    const adultGate=await enter(page);
    expect(adultGate.status(),await adultGate.text()).toBe(303);
    expect((await select(page,adult)).ok()).toBe(true);
    await page.context().route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());

    for(const [n,track] of [[3,'MTB'],[4,'Cardio']]){
      await addBook(n);
      await db.prepare('UPDATE subjects SET legacy_track=? WHERE id=?').bind(track,book(n)).run();
    }
    const send=data=>post(page,'/api/requests',data,adult);
    const count=()=>db.prepare(`SELECT (SELECT count(*) FROM learner_requests) receipts,
      (SELECT count(*) FROM ai_jobs) jobs,(SELECT count(*) FROM learning_lessons) lessons`).first();
    await page.goto(origin+'/?sach='+book(3));
    await page.locator('.lh-extra-toggle').click();
    const form=page.locator('.lh-folio-requests form');
    await form.getByRole('textbox').fill('Ôn cách đặt lịch');
    const sent=[];
    await page.route('**/api/requests',async route=>{
      if(route.request().method()!=='POST')return route.continue();
      sent.push(route.request().postDataJSON());
      const accepted=await route.fetch();
      if (active==='previous') return route.fulfill({response:accepted});
      expect(accepted.status(),await accepted.text()).toBe(201);
      return route.abort();
    });
    const button=form.getByRole('button');
    active='previous';
    await button.click();
    await expect(form.getByRole('alert')).toContainText('Phiên bản này');
    expect(await count()).toEqual({receipts:0,jobs:0,lessons:0});
    active='candidate';
    await button.click();
    await expect(form.getByRole('alert')).toContainText('Chưa xác nhận');
    expect(sent[1]).toEqual(sent[0]);
    active='previous';
    await button.click();
    await expect(form.getByRole('status')).toBeVisible();
    expect(sent).toHaveLength(2);
    expect((await send(sent[0])).status()).toBe(400);
    active='candidate';
    const raw=sent[0];
    const replies=await Promise.all([send(raw),send(raw)]);
    expect(replies.map(r=>r.status())).toEqual([201,201]);
    expect((await send({...raw,text:'Khác'})).status()).toBe(409);
    expect((await send({...raw,subjectId:book(4)})).status()).toBe(409);
    const row=await db.prepare(`SELECT r.id,j.id actual FROM learner_requests r JOIN ai_jobs j
      ON j.ref_id=r.id AND j.id=r.job_id AND j.learner_id=r.learner_id AND j.subject_id=r.subject_id`).first();
    expect(row.actual).toBeTruthy();
    expect(await count()).toEqual({receipts:1,jobs:1,lessons:0});
    const oldCallback=await mf.getWorker('callback-old');
    const newCallback=await mf.getWorker('callback-new');
    const api='http://localhost/api/automation/v2/jobs/';
    const requestJob=(worker,path,{method='GET',token,body,headers={}}={})=>worker.fetch(api+path,{
      method,headers:{authorization:'Bearer lhk_fixture_'+localKey,
        ...(token ? {'X-Lease-Token':token} : {}),...headers},body});
    const jsonJob=(worker,path,data,token)=>requestJob(worker,path,{method:'POST',token,headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    const voices={f:'Anna (German (Germany))',m:'Reed (German (Germany))'};
    const lang='de-DE';
    const leaseInput={kinds:['plan'],subjectIds:[book(3)],max:1,capabilities:['lesson-v3','tts'],
      ttsVoices:{[lang]:voices},runner:{name:'fixture',version:'1',model:'none'}};
    await db.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('sk_rehearsal-modalverb',?,?,'modalverb-infinitiv','Modalverb','active','user','t','t')`).bind(book(3),adult).run();
    const leased=await jsonJob(oldCallback,'lease',leaseInput);
    expect(leased.ok,await leased.clone().text()).toBe(true);
    const {jobs:[lease]}=await leased.json();
    expect(lease?.jobId).toBe(row.actual);
    const token=lease.leaseToken;
    const contextReply=await requestJob(oldCallback,row.actual+'/context',{token});
    expect(contextReply.ok,await contextReply.clone().text()).toBe(true);
    const context=await contextReply.json();
    const lesson=JSON.parse(readFileSync(new URL('../../fixtures/lessons/deutsch-modalverb.json',import.meta.url),'utf8'));
    const result=fakeResult(context,lesson);
    const lostReply=await jsonJob(newCallback,row.actual+'/result',result,token);
    expect(lostReply.ok,await lostReply.clone().text()).toBe(true);
    await lostReply.body?.cancel();
    const readback=await requestJob(oldCallback,row.actual);
    const saved=await readback.json();
    expect(saved.status).toBe('succeeded');
    expect(saved.outcome.extraLessonIds).toHaveLength(1);
    const replay=await jsonJob(oldCallback,row.actual+'/result',result,token);
    expect((await replay.json()).replayed).toBe(true);

    active='previous';
    const receipt=await (await page.request.get(origin+'/api/requests?id='+row.id)).json();
    expect(receipt.request.resultLessonId).toBe(saved.outcome.extraLessonIds[0]);
    active='candidate';
    expect((await (await send(raw)).json()).request.resultLessonId).toBe(receipt.request.resultLessonId);
    expect(await count()).toEqual({receipts:1,jobs:1,lessons:1});

    // A genuinely new gesture is independent, even with identical text.
    const next={...raw,clientRequestId:crypto.randomUUID()};
    const race=await Promise.all([send(next),send(next)]);
    expect(race.map(r=>r.status())).toEqual([201,201]);
    const ids=await Promise.all(race.map(async r=>(await r.json()).request.id));
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).not.toBe(row.id);
    expect(await count()).toEqual({receipts:2,jobs:2,lessons:1});
    await db.prepare(`CREATE TRIGGER lost_receipt BEFORE INSERT ON learner_requests
      BEGIN SELECT RAISE(IGNORE); END`).run();
    const interruption=await send({...raw,clientRequestId:crypto.randomUUID()});
    expect(interruption.ok()).toBe(false);
    expect(await count()).toEqual({receipts:2,jobs:2,lessons:1});
  } finally {
    server.closeAllConnections();
    server.close();
    prior.sqlite.close();
    await mf.dispose();
    rmSync(root,{recursive:true,force:true});
  }
});
