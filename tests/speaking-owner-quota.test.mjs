// Repeat calls on the owner-only Speaking pilot, through the real routes: today's cap, an open call and "switched off"
// are told apart, and a closed call frees the next start when the cap allows it. Synthetic identities only; the mail
// provider is a mocked fetch, the Durable Object is a stub and nothing leaves the process.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {verifiedLegacyEnrollment} from './speaking-owner-consent-fixture.mjs';
import { rememberOwnerDevice } from '../lib/speaking/owner-device.ts';
import { profileNoticeHash } from '../lib/speaking/profile-notice.ts';
import {memoryDb} from './d1-adapter.mjs';
import {HOUSE_COOKIE,PROFILE_COOKIE,signValue} from '../lib/household.ts';
import {finishSpeakingControl} from '../lib/speaking/store.ts';
import {maskEmail} from '../lib/speaking/owner-code.ts';
import {speakingBlockMessage,speakingUnavailable} from '../lib/speaking/contracts.ts';
import {berlinDay,nextBerlinCutoff} from '../lib/daily-policy.ts';

const runtime = globalThis.ownerQuotaFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.ownerQuotaFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.ownerQuotaFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const ownerRoute = await import('../app/api/speaking/owner/route.ts');
const callsRoute = await import('../app/api/speaking/calls/route.ts');
const pendingRoute = await import('../app/api/speaking/calls/pending/route.ts');
const topicRoute = await import('../app/api/speaking/topic/route.ts');
hooks.deregister();

const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const ownerSubject='sub_cccccccccccccccccccc';
const otherSubject='sub_dddddddddddddddddddd';
const secret='s'.repeat(40);
const origin='https://hub.example.test';
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const env={
  APP_ENV:'production',ENVIRONMENT:'production',APP_ORIGIN:origin,
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner+','+other,PROFILE_COOKIE_SECRET:secret,
  HOUSEHOLD_LIMITER:{async limit(){return {success:true};}},
  RESEND_API_KEY:'synthetic-mail-key',EMAIL_FROM:'Learning Hub <no-reply@example.test>',
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:ownerSubject,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'3',
};

function setEnv(values) {
  for (const key of Object.keys(runtime.env)) delete runtime.env[key];
  Object.assign(runtime.env,values);
}

/** A stub room: "connect" answers like a live call, "status" reports closed. Records what it was asked. */
function stubRoom() {
  const asked=[];
  const room={idFromName:name=>name,get:()=>({fetch:async(_url,init)=>{
    const body=JSON.parse(init.body);
    asked.push([body.id,body.action]);
    const now=Date.now();
    if (body.action==='connect')
      return Response.json({id:body.id,phase:'active',generation:1,startedAt:now,deadlineAt:now+300_000,serverNow:now,answer:'synthetic-sdp'});
    return Response.json({id:body.id,phase:'closed',generation:1});
  }})};
  return {room,asked};
}

function setup(t,overrides={}) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner','owner@example.test',1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  const subject=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tiếng Đức thử','skill','active','language','de-DE',?,'t','t')`);
  subject.run(ownerSubject,owner,owner);subject.run(otherSubject,other,other);
  verifiedLegacyEnrollment(db,{profile:owner,account:owner,subject:ownerSubject,project:env.SPEAKING_OWNER_OPENAI_PROJECT});
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id,verified_at) VALUES(?,?,1)').run(owner,owner);
  const {room,asked}=stubRoom();
  setEnv({...env,DB:db,SPEAKING_ROOM:room,...overrides});
  return {db,asked};
}

async function browser(profile,remembered=false) {
  const jar=new Map([
    [HOUSE_COOKIE,await signValue(secret,'house:'+(Date.now()+86_400_000))],
    [PROFILE_COOKIE,await signValue(secret,profile)],
  ]);
  if (remembered) {
    const line=await rememberOwnerDevice(runtime.env.DB,secret,
      {profile:owner,account:owner,subject:ownerSubject,project:env.SPEAKING_OWNER_OPENAI_PROJECT},null,true,1);
    const [key,value]=line.split(';')[0].split('=');
    jar.set(key,value);
  }
  const header=()=>[...jar].filter(([,v])=>v).map(([k,v])=>k+'='+encodeURIComponent(v)).join('; ');
  const call=async(route,path,method,body)=>{
    runtime.headers=new Headers({cookie:header()});
    const response=await route[method](new Request(origin+path,{method,headers:{cookie:header(),origin,'content-type':'application/json'},
      ...(body ? {body:JSON.stringify(body)} : {})}));
    for (const line of response.headers.getSetCookie()) {
      const [pair]=line.split(';');
      const at=pair.indexOf('=');
      jar.set(pair.slice(0,at),decodeURIComponent(pair.slice(at+1)));
    }
    return response;
  };
  return {
    post:body=>call(ownerRoute,'/api/speaking/owner','POST',body),
    state:()=>call(ownerRoute,'/api/speaking/owner','GET'),
    preflight:async(subject=ownerSubject)=>{
      const value=await (await call(topicRoute,`/api/speaking/topic?subject=${subject}&preflight=1`,'GET')).json();
      if (value.callBlocked?.resetAt) {
        assert.equal(value.callBlocked.resetAt,Date.parse(nextBerlinCutoff(berlinDay())),'the page is told when the count starts again');
        delete value.callBlocked.resetAt;
      }
      return value;
    },
    // Today's count comes with the next Berlin midnight; the page formats it in the device's own clock.
    pending:async()=>{
      runtime.headers=new Headers({cookie:header()});
      const value=await (await call(pendingRoute,'/api/speaking/calls/pending','GET')).json();
      if (value.today) {
        assert.equal(value.today.resetAt,Date.parse(nextBerlinCutoff(berlinDay())));
        delete value.today.resetAt;
      }
      return value;
    },
    start:async(subjectId=ownerSubject,requestId=crypto.randomUUID())=>{
      const preflight=await (await call(topicRoute,`/api/speaking/topic?subject=${subjectId}`,'GET')).json();
      return call(callsRoute,'/api/speaking/calls','POST',{requestId,subjectId,assignmentId:null,
        consentVersion:2,scope:preflight.owner?.startScope,offer});
    },
  };
}


function quietLogs(t) {
  for (const level of ['log','warn','error','info']) t.mock.method(console,level,()=>{});
}

async function steppedUpOwner() {
  const me=await browser(owner,true);
  const status=await (await me.state()).json();
  const consent=await me.post({action:'consent',scope:status.scope,revision:status.revision,hash:await profileNoticeHash()});
  assert.equal(consent.status,200,await consent.text());
  return {me};
}

test('a closed call frees the next start up to the configured cap; each refusal says exactly why',async t=>{
  const {db,asked}=setup(t);
  quietLogs(t);
  const {me}=await steppedUpOwner(t);
  const ids=[];
  for (let n=0; n<3; n++) {
    assert.deepEqual(await me.pending(),{pending:false,today:{used:n,limit:3}},'today is shown before the mic, call '+(n+1));
    const ready=await me.preflight();
    assert.equal(ready.callAvailable,true,'call '+(n+1)+' may start');
    assert.equal(ready.callBlocked,undefined);
    const started=await me.start();
    assert.equal(started.status,200,'call '+(n+1)+' starts');
    const {id}=await started.json();
    ids.push(id);
    // While it is open: "an open call", never "switched off", and no second start.
    const open=await me.preflight();
    assert.deepEqual([open.callAvailable,open.callBlocked],[false,{reason:'pending'}]);
    const second=await me.start();
    assert.equal(second.status,409);
    assert.equal((await second.json()).error,speakingBlockMessage({reason:'pending'}));
    // The room confirms the provider closed it (the only writer of closed).
    await finishSpeakingControl(db,owner,id,'closed');
  }
  assert.equal(new Set(ids).size,3);
  assert.deepEqual(asked.filter(([,action])=>action==='connect').map(([id])=>id),ids);

  const spent=await me.preflight();
  assert.deepEqual([spent.callAvailable,spent.callBlocked],[false,{reason:'quota',used:3,limit:3}]);
  assert.deepEqual(await me.pending(),{pending:false,today:{used:3,limit:3}});
  const refused=await me.start();
  assert.equal(refused.status,429);
  const text=(await refused.json()).error;
  assert.equal(text,'Hôm nay đã dùng 3/3 lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin.');
  assert.doesNotMatch(text,/tạm tắt/);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_calls').get().n,3,'no fourth call row');
});

test('the production setting of one call per day explains the refusal instead of "tạm tắt"',async t=>{
  const {db}=setup(t,{SPEAKING_OWNER_PER_DAY:'1'});
  quietLogs(t);
  const {me}=await steppedUpOwner(t);
  const started=await me.start();
  assert.equal(started.status,200);
  await finishSpeakingControl(db,owner,(await started.json()).id,'closed');
  const next=await me.preflight();
  assert.deepEqual([next.callAvailable,next.callBlocked],[false,{reason:'quota',used:1,limit:1}]);
  assert.equal(speakingBlockMessage(next.callBlocked),'Hôm nay đã dùng 1/1 lượt gọi. Lượt mới mở lại sau 00:00 giờ Berlin.');
  assert.equal((await me.start()).status,429);
  // A value above the hard cap of 3 still gives 3.
  setEnv({...runtime.env,SPEAKING_OWNER_PER_DAY:'9'});
  assert.deepEqual(await me.pending(),{pending:false,today:{used:1,limit:3}});
  assert.equal((await me.preflight()).callAvailable,true);
});

test('other profiles stay denied and learn nothing about the pilot owner\'s use; switched off is still "tạm tắt"',async t=>{
  const {db}=setup(t);
  quietLogs(t);
  const {me}=await steppedUpOwner(t);
  const started=await me.start();
  assert.equal(started.status,200);
  await finishSpeakingControl(db,owner,(await started.json()).id,'closed');

  const them=await browser(other);
  const own=await them.preflight(otherSubject);
  assert.deepEqual([own.callAvailable,own.callBlocked],[false,{reason:'off'}]);
  assert.deepEqual(await them.pending(),{pending:false},'no count or cap for a profile without access');
  const denied=await them.start(otherSubject);
  assert.equal(denied.status,503);
  assert.equal((await denied.json()).error,speakingUnavailable+'.');
  assert.equal((await them.start(ownerSubject)).status,503,'the owner notebook does not open for another profile');
  assert.equal((await (await them.state()).json()).recipient,undefined,'no masked address for other profiles');
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_calls WHERE learner_id=?').get(other).n,0);

  // The kill switch is the one case that says "tạm tắt" for the owner too.
  setEnv({...runtime.env,SPEAKING_OWNER_PILOT:'false'});
  const off=await me.preflight();
  assert.deepEqual([off.callAvailable,off.callBlocked],[false,{reason:'off'}]);
  assert.equal(speakingBlockMessage(off.callBlocked),speakingUnavailable+'.');
});

test('the owner sees only a masked form of the exact recipient before Send',async t=>{
  setup(t);
  quietLogs(t);
  const me=await browser(owner,true);
  const state=await (await me.state()).json();
  assert.equal(state.recipient,'o•••@e•••.test');
  assert.doesNotMatch(JSON.stringify(state),/owner@example\.test/);
  assert.equal(maskEmail('anna.berg@mail.uni-example.de'),'a•••@m•••.de');
  assert.equal(maskEmail('x@localhost'),'x•••@l•••');
  assert.equal(maskEmail('@broken'),null);
});

test('opening the lesson never counts; a call counts once when admitted, even when the same Start is replayed',async t=>{
  const {db}=setup(t);
  quietLogs(t);
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11,22,30)});
  // Before Speaking is switched on, the lesson offers the Settings link and counts nothing.
  const fresh=await browser(owner);
  const setup1=await fresh.preflight();
  assert.deepEqual([setup1.callAvailable,setup1.callBlocked],[false,{reason:'setup'}]);
  const {me}=await steppedUpOwner(t);
  // Opening (and reopening) the lesson, or a refused microphone that never reaches Start, leaves the count at 0.
  for (let n=0;n<5;n++) assert.equal((await me.preflight()).callAvailable,true);
  assert.deepEqual((await me.pending()).today,{used:0,limit:3});
  // A double tap or network retry of one Start is the same call.
  const requestId=crypto.randomUUID();
  const first=await me.start(ownerSubject,requestId);
  const again=await me.start(ownerSubject,requestId);
  assert.equal(first.status,200);
  assert.equal((await again.json()).id,(await first.json()).id);
  assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_calls').get().n,1);
  // Leaving the page or the 5-minute timeout closes it; it stays counted exactly once.
  const id=db.sqlite.prepare('SELECT id FROM speaking_calls').get().id;
  await finishSpeakingControl(db,owner,id,'closed');
  await finishSpeakingControl(db,owner,id,'closed');
  assert.deepEqual((await me.pending()).today,{used:1,limit:3});
  // 23:30 UTC is 00:30 in Berlin: a new Berlin day starts from zero.
  t.mock.timers.setTime(Date.UTC(2026,11,11,23,30));
  assert.deepEqual((await me.pending()).today,{used:0,limit:3});
});
