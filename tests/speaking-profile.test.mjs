import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { grantConsentRow } from './speaking-owner-consent-fixture.mjs';
import { AUDIO_FEEDBACK_VERSION, audioFeedbackHash } from '../lib/speaking/audio-feedback-notice.ts';
import { memoryDb } from './d1-adapter.mjs';
import { PROFILE_COOKIE, MANAGE_COOKIE, signValue } from '../lib/household.ts';
import { berlinDay } from '../lib/daily-policy.ts';
import { practiceTopic } from '../lib/speaking/contracts.ts';
import { saveSpeakingResult } from '../lib/speaking/results.ts';
import { wavBytes } from '../lib/speaking/audio-clip.ts';
import { callScopeAllowed, readCall } from '../lib/speaking/store.ts';

const runtime=globalThis.speakingProfileFixture={env:{},headers:new Headers()};
const hooks=registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.speakingProfileFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.speakingProfileFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const owner=await import('../app/api/speaking/owner/route.ts');
const profiles=await import('../app/api/profiles/route.ts');
const calls=await import('../app/api/speaking/calls/route.ts');
const audio=await import('../app/api/speaking/calls/[id]/audio-feedback/route.ts');
hooks.deregister();

const origin='https://hub.example.test';
const learner='usr_adult';
const linked='prf_0123456789abcdef0123';
const german='sub_aaaaaaaaaaaaaaaaaaaa';
const chinese='sub_bbbbbbbbbbbbbbbbbbbb';
const french='sub_cccccccccccccccccccc';
const project='proj_Profile1234';
const email='adult@example.test';
const germanAssignment='la_11111111111111111111';
const chineseAssignment='la_22222222222222222222';
const secret='fixture-secret-'.repeat(3);
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';

function providerResponse(answer) {
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(answer)}]}]});
}
const note={speaker:'learner',status:'ok',summary:'Bạn lên giọng ở cuối câu.',notes:[
  {area:'melody',heard:'Kommst du morgen?',tip:'Thử lên giọng ở âm cuối.'},
]};
const overlap={speaker:'unclear',status:'overlap',summary:'',notes:[]};

async function setup(t,{legacy=false}={}) {
  const db=memoryDb({through:legacy ? '0064' : '0065'});
  t.after(()=>db.sqlite.close());
  const users=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,'learner','active',1)");
  users.run(learner,'Adult',email,1);
  users.run(linked,'Linked','profile+'+linked+'@local.invalid',0);
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(learner);
  settings.run(linked);
  if (legacy) {
    db.sqlite.prepare(`INSERT INTO speaking_owner_enrollments(learner_id,account_id,subject_id,project_id,generation,enrolled_at,updated_at)
      VALUES(?,?,?,?,7,1,1)`).run(linked,learner,german,project);
    await grantConsentRow(db,{profile:linked,account:learner,subject:german,project});
    db.sqlite.prepare(`INSERT INTO speaking_audio_consents
      (learner_id,revision,speaking_revision,notice_version,notice_hash,action,acted_at) VALUES(?,1,1,?,?,'grant',1)`)
      .run(linked,AUDIO_FEEDBACK_VERSION,await audioFeedbackHash());
    db.sqlite.exec(readFileSync(new URL('../drizzle/0065_speaking_profile.sql',import.meta.url),'utf8'));
  }
  const caseLearner=legacy ? linked : learner;
  function notebook(id,locale) {
    db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
      VALUES(?,?,?,'skill','active','language',?,?,'t','t')`).run(id,caseLearner,'Sổ '+locale,locale,caseLearner);
  }
  function assignment(id,subject,locale) {
    const day=berlinDay(), stamp=new Date().toISOString();
    db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded',?,?,?,'2099')`).run(id,caseLearner,subject,day,id,stamp,stamp);
    db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
      VALUES(?,?,?,?,'speak',?,?,5,?)`).run(id,caseLearner,subject,day,id,JSON.stringify(practiceTopic(locale)),stamp);
  }
  notebook(german,'de-DE');
  notebook(french,'fr-FR');
  const issuer='https://access-'+crypto.randomUUID()+'.example.test';
  const {publicKey,privateKey}=await generateKeyPair('RS256',{extractable:true});
  const jwk={...await exportJWK(publicKey),kid:'fixture',alg:'RS256'};
  const mail=[],rooms=[],requests=[];
  const provider={reply:async()=>providerResponse(overlap)};
  t.mock.method(globalThis,'fetch',async(address,init)=>{
    const endpoint=String(address);
    if (endpoint===issuer+'/cdn-cgi/access/certs') return Response.json({keys:[jwk]});
    if (endpoint==='https://api.resend.com/emails') {
      mail.push(JSON.parse(init.body));
      return Response.json({id:'fake'});
    }
    if (endpoint==='https://api.openai.com/v1/responses') {
      requests.push(JSON.parse(init.body));
      return provider.reply();
    }
    assert.fail('Unexpected outbound request: '+endpoint);
  });
  Object.assign(runtime.env,{DB:db,APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
    HOUSEHOLD_GATE:'access',HOUSEHOLD_LEGACY_PROFILE_IDS:learner,PROFILE_COOKIE_SECRET:secret,
    ACCESS_TEAM_DOMAIN:issuer,APP_ACCESS_AUD:'fixture',HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
    SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_OPENAI_PROJECT:project,SPEAKING_OWNER_RETENTION:'openai-standard-30d',
    SPEAKING_OWNER_PER_DAY:'3',SPEAKING_AUDIO_FEEDBACK:'true',OPENAI_ENABLED:'true',OPENAI_API_KEY:'fake-provider-key',
    RESEND_API_KEY:'fake-mail-key',EMAIL_FROM:'Learning Hub <sender@example.test>',
    SPEAKING_ROOM:{idFromName:id=>id,get:()=>({fetch:async(_url,init)=>{
      const body=JSON.parse(init.body);
      rooms.push(body);
      return Response.json({id:body.id,phase:body.action==='connect' ? 'active' : 'closed'});
    }})}});
  async function browser({identity=email,profile=caseLearner,manage=false}={}) {
    const cookies=new Map([[PROFILE_COOKIE,await signValue(secret,profile)]]);
    if (manage) cookies.set(MANAGE_COOKIE,await signValue(secret,String(Math.floor(Date.now()/1000)+3600)));
    const token=identity && await new SignJWT({email:identity}).setProtectedHeader({alg:'RS256',kid:'fixture'})
      .setIssuer(issuer).setAudience('fixture').setSubject(identity).setJti(crypto.randomUUID()).setExpirationTime('1h').sign(privateKey);
    async function send(route,path,method,payload,id) {
      const headers=new Headers({cookie:[...cookies].map(([key,value])=>key+'='+encodeURIComponent(value)).join('; '),
        origin,'content-type':'application/json',...(token && {'cf-access-jwt-assertion':token})});
      runtime.headers=headers;
      const response=await route[method](new Request(origin+path,{method,headers,
        ...(payload && {body:JSON.stringify(payload)})}),{params:Promise.resolve({id})});
      for (const header of response.headers.getSetCookie()) {
        const [pair]=header.split(';'), at=pair.indexOf('=');
        cookies.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
      }
      return response;
    }
    const settings=()=>send(owner,'/api/speaking/owner','GET');
    return {settings,state:async()=> (await settings()).json(),
      act:(state,action,more={})=>send(owner,'/api/speaking/owner','POST',{action,scope:state.scope,revision:state.revision,...more}),
      select:id=>send(profiles,'/api/profiles','POST',{action:'select',id}),
      start:(subjectId=german,requestId=crypto.randomUUID(),assignmentId=null)=>send(calls,'/api/speaking/calls','POST',{subjectId,requestId,
        assignmentId,consentVersion:2,ownerConsent:{microphone:true,retention:'openai-standard-30d'},offer}),
      clip:(id,body)=>send(audio,'/api/speaking/calls/'+id+'/audio-feedback','POST',body,id),
      readClip:id=>send(audio,'/api/speaking/calls/'+id+'/audio-feedback','GET',undefined,id),
    };
  }
  return {db,caseLearner,browser,mail,rooms,requests,provider,notebook,assignment};
}
async function enable(browser,state) {
  const enabled=await browser.act(state,'consent',{hash:state.noticeHash});
  assert.equal(enabled.status,200,await enabled.text());
}

test('one OTP and consent persist across personal sessions and eligible notebooks with shared quota',async t=>{
  const {db,browser,mail,rooms,notebook}=await setup(t);
  const a=await browser(), b=await browser(), wrong=await browser({identity:'other@example.test'});
  const selected=await browser({identity:null}), manage=await browser({manage:true});
  assert.equal((await manage.settings()).status,404);
  assert.ok((await selected.state()).blocked);
  const state=await a.state();
  assert.equal(state.verified,false);
  assert.equal(state.recipient,'a•••@e•••.test');
  const sent=await a.act(state,'send');
  assert.equal(sent.status,200,await sent.text());
  assert.equal(mail[0].to,email);
  const code=/Mã mở bài Nói: (\d{6})/.exec(mail[0].text)[1];
  assert.equal((await b.act(await b.state(),'verify',{code})).status,403);
  const verified=await a.act(state,'verify',{code});
  assert.equal(verified.status,200,await verified.text());
  db.sqlite.prepare('UPDATE speaking_profile_verifications SET verified_at=?').run(Date.now()-366*86_400_000);
  assert.equal((await b.state()).verified,true);
  assert.equal((await b.start()).status,503);
  await enable(b,await b.state());
  assert.equal((await a.state()).granted,true);
  assert.equal(mail.length,1);
  assert.equal((await wrong.start()).status,403);
  assert.equal((await selected.start()).status,403);
  runtime.env.HOUSEHOLD_GATE='passphrase';
  assert.equal((await a.start()).status,503);
  runtime.env.HOUSEHOLD_GATE='access';
  const key=crypto.randomUUID();
  const first=await a.start(german,key);
  assert.equal(first.status,200,await first.clone().text());
  const {id}=await first.json();
  assert.equal((await b.start(german,key)).status,403);
  assert.equal(await callScopeAllowed(db,runtime.env,await readCall(db,learner,id),rooms.at(-1).ownerPermit,Date.now()),true);
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  notebook(chinese,'zh-CN');
  assert.equal((await a.start(french)).status,404);
  for (const book of [chinese,german]) {
    const answer=await b.start(book);
    assert.equal(answer.status,200,await answer.text());
    db.sqlite.exec("UPDATE speaking_calls SET status='closed'");
  }
  assert.equal((await a.start(chinese)).status,429);
  db.sqlite.prepare('UPDATE user SET email=? WHERE id=?').run('changed@example.test',learner);
  db.sqlite.prepare('UPDATE user SET email=? WHERE id=?').run(email,learner);
  assert.equal((await a.state()).verified,false);
  assert.equal((await a.state()).granted,false);
});

test('migration preserves verified legacy link without OTP or upgraded consent',async t=>{
  const {browser,mail,db}=await setup(t,{legacy:true});
  const a=await browser();
  const state=await a.state();
  assert.equal(state.verified,true);
  assert.equal(state.granted,false);
  assert.equal(db.sqlite.prepare('SELECT generation FROM speaking_profile_verifications').get().generation,7);
  assert.equal((await a.start()).status,503);
  await enable(a,state);
  assert.equal(mail.length,0);
  const revoke=await a.act(await a.state(),'revoke');
  assert.equal(revoke.status,200,await revoke.text());
  assert.equal((await a.state()).verified,false);
  assert.equal(db.sqlite.prepare('SELECT enrolled_at FROM speaking_owner_enrollments').get().enrolled_at,null);
  assert.equal((await a.act(state,'consent',{hash:state.noticeHash})).status,409);
});

test('same-session closed clip is claimed once, never saved, and a late result cannot survive withdrawal',async t=>{
  const {browser,db,provider,requests}=await setup(t,{legacy:true});
  const a=await browser(), b=await browser();
  await enable(a,await a.state());
  const started=await a.start();
  assert.equal(started.status,200,await started.clone().text());
  const {id}=await started.json();
  const samples=new Int16Array(32_000).fill(4000);
  const clip={requestId:crypto.randomUUID(),audio:Buffer.from(wavBytes(samples)).toString('base64'),
    segments:[{atMs:0,afterPartnerMs:600}]};
  assert.equal((await a.clip(id,clip)).status,409);
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  assert.equal((await b.clip(id,clip)).status,404);
  let dispatch;
  const dispatched=new Promise(resolve=>{dispatch=resolve;});
  let respond;
  provider.reply=()=>new Promise(resolve=>{respond=resolve;dispatch();});
  const processing=a.clip(id,clip);
  await dispatched;
  const duplicate=await a.clip(id,clip);
  assert.equal((await duplicate.json()).feedback.status,'pending');
  assert.equal(requests.length,1);
  assert.equal(requests[0].store,false);
  assert.ok(JSON.stringify(requests[0]).includes('"input_audio"'));
  const stopped=await b.act(await b.state(),'withdraw');
  assert.equal(stopped.status,200,await stopped.text());
  await enable(b,await b.state());
  respond(providerResponse(note));
  const finished=await processing;
  assert.equal((await finished.json()).feedback.status,'failed');
  assert.equal((await a.clip(id,clip)).status,404);
  assert.equal((await (await b.readClip(id)).json()).feedback.status,'failed');
  assert.equal(db.sqlite.prepare('SELECT outcome FROM speaking_audio_feedback').get().outcome,null);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_history').get().n,0);
});


test('valid feedback is saved independently and a note is visible only after the main result',async t=>{
  const {browser,db,provider,requests,caseLearner,notebook,assignment,mail}=await setup(t,{legacy:true});
  const a=await browser(), b=await browser();
  await enable(a,await a.state());
  assignment(germanAssignment,german,'de-DE');
  const started=await a.start(german,crypto.randomUUID(),germanAssignment);
  assert.equal(started.status,200,await started.clone().text());
  const {id}=await started.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  provider.reply=async()=>providerResponse(note);
  const clip={requestId:crypto.randomUUID(),audio:Buffer.from(wavBytes(new Int16Array(32_000).fill(4000))).toString('base64'),
    segments:[{atMs:0,afterPartnerMs:600}]};
  const submitted=await a.clip(id,clip);
  assert.equal(submitted.status,200,await submitted.clone().text());
  assert.equal((await submitted.json()).feedback,null);
  assert.equal(db.sqlite.prepare('SELECT status FROM speaking_audio_feedback').get().status,'done');
  assert.equal((await (await b.readClip(id)).json()).feedback,null);
  const evidence={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:true};
  const mainResult=await saveSpeakingResult(db,await readCall(db,caseLearner,id),evidence,'thu-5-1030',true,new Date());
  assert.equal(mainResult.assignmentId,germanAssignment);
  const main=db.sqlite.prepare('SELECT * FROM speaking_history WHERE id=?').get(id);
  assert.equal((await (await b.readClip(id)).json()).feedback.notes[0].area,'melody');
  assert.equal((await a.clip(id,clip)).status,200);
  assert.equal(requests.length,1);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM speaking_history WHERE id=?').get(id),main);
  const data=db.sqlite.prepare('SELECT * FROM speaking_audio_feedback').get();
  assert.equal(JSON.stringify(data).includes(clip.audio),false);
  assert.equal(JSON.stringify(data).includes('data:audio'),false);

  notebook(chinese,'zh-CN');
  assignment(chineseAssignment,chinese,'zh-CN');
  assert.equal((await b.start(german,crypto.randomUUID(),chineseAssignment)).status,404);
  const other=await b.start(chinese,crypto.randomUUID(),chineseAssignment);
  assert.equal(other.status,200,await other.clone().text());
  const {id:otherId}=await other.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(otherId);
  provider.reply=async()=>providerResponse(overlap);
  const absent=await b.clip(otherId,{...clip,requestId:crypto.randomUUID()});
  assert.equal((await absent.json()).feedback.reason,'overlap');
  assert.equal((await readCall(db,caseLearner,otherId)).assignment_id,chineseAssignment);
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(chineseAssignment).completed_at,null);
  assert.equal(mail.length,0);
  assert.equal((await a.start(german)).status,200);
  db.sqlite.exec("UPDATE speaking_calls SET status='closed'");
  assert.equal((await b.start(chinese)).status,429);
});


test('profile switch invalidates an unsent clip even after returning to the same profile',async t=>{
  const {db,browser,requests}=await setup(t,{legacy:true});
  const a=await browser();
  await enable(a,await a.state());
  const started=await a.start();
  assert.equal(started.status,200,await started.clone().text());
  const {id}=await started.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  assert.equal((await a.select(learner)).status,200);
  assert.equal((await a.select(linked)).status,200);
  const clip={requestId:crypto.randomUUID(),audio:Buffer.from(wavBytes(new Int16Array(32_000).fill(4000))).toString('base64'),
    segments:[{atMs:0,afterPartnerMs:600}]};
  assert.equal((await a.clip(id,clip)).status,404);
  assert.equal(requests.length,0);
  assert.equal((await a.state()).granted,true);
});
