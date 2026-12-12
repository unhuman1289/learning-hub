import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hashPassword} from 'better-auth/crypto';
import {memoryDb} from './d1-adapter.mjs';
import {grantConsentRow} from './speaking-owner-consent-fixture.mjs';
import {OWNER_COOKIE,OWNER_STEP_UP_MS,clearOwnerStepUp,issueOwnerStepUp,ownerEligible,ownerPilot,ownerPermitHash,revokeOwnerStepUp} from '../lib/speaking/owner.ts';
import {admitSpeakingCall,canReconnectSpeaking,canStartSpeaking,finishSpeakingControl,ownerCallState,readCall,readySpeakingLocale,speakingAccess} from '../lib/speaking/store.ts';
import {startSpeakingInput} from '../lib/speaking/contracts.ts';
import {SpeakingCallRoom} from '../build/speaking-call.ts';
import {withdrawOwnerConsent} from '../lib/speaking/owner-consent.ts';
import {TranscriptBuffer,maxTranscriptFragments} from '../lib/speaking/transcript.ts';
import {saveSpeakingResult} from '../lib/speaking/results.ts';
import {emptySpeakingEvidence} from '../lib/speaking/evidence.ts';

// Synthetic identities only. The owner is a legacy Hub account shown as a household profile.
const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const ownerSubject='sub_aaaaaaaaaaaaaaaaaaaa';
const otherSubject='sub_bbbbbbbbbbbbbbbbbbbb';
const password='synthetic owner passphrase';
const secret='s'.repeat(40);
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const startAt=Date.parse('2026-12-10T09:00:00Z');
const consent={microphone:true,retention:'openai-standard-30d'};
const pilotEnv={
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner,PROFILE_COOKIE_SECRET:secret,
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:ownerSubject,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
  SPEAKING_ROOM:{},
};
const householdEnv={...pilotEnv,SPEAKING_OWNER_PILOT:'false',SPEAKING_ENABLED:'true',SPEAKING_PRIVACY_VERIFIED:'true',SPEAKING_ENDPOINT_ZDR_VERIFIED:'true',
  SPEAKING_PER_LEARNER:'2',SPEAKING_PER_DAY:'4'};

async function setup(t) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner','owner@example.test',1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  db.sqlite.prepare("INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at) VALUES('acc_owner',?,'credential',?,?,1)")
    .run(owner,owner,await hashPassword(password));
  const subject=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tiếng Đức thử','skill','active','language','de-DE',?,'t','t')`);
  subject.run(ownerSubject,owner,owner);subject.run(otherSubject,other,other);
  // The owner already switched Speaking on in Settings; consent itself is covered by speaking-owner-consent.test.mjs.
  await grantConsentRow(db,ownerPilot(pilotEnv));
  return db;
}
const start=(subjectId=ownerSubject,extra={})=>startSpeakingInput.parse({requestId:crypto.randomUUID(),subjectId,assignmentId:null,consentVersion:2,offer,...extra});
const cookieHeader=setCookie=>setCookie.split(';')[0];
// Permit tests here are about admission, not enrollment: no extra guard.
const anyScope={sql:'1',params:[]};

test('owner pilot fails closed for every missing, unsupported or malformed binding',()=>{
  assert.deepEqual(ownerPilot(pilotEnv),{profile:owner,account:owner,subject:ownerSubject,project:'proj_SyntheticFixture01',quota:{owner:2,total:2}});
  assert.deepEqual(ownerPilot({...pilotEnv,SPEAKING_OWNER_PER_DAY:'50'}).quota,{owner:3,total:3});
  for (const [key,value] of [
    ['SPEAKING_OWNER_PILOT','1'],['SPEAKING_OWNER_PILOT',undefined],['HOUSEHOLD_GATE',undefined],['OPENAI_ENABLED','false'],
    ['OPENAI_API_KEY',''],['PROFILE_COOKIE_SECRET','short'],['SPEAKING_OWNER_RETENTION','zero-data-retention'],
    ['SPEAKING_OWNER_RETENTION',undefined],['SPEAKING_OWNER_PROFILE_ID',''],['SPEAKING_OWNER_PROFILE_ID','owner;drop'],
    ['SPEAKING_OWNER_ACCOUNT_ID',undefined],['SPEAKING_OWNER_SUBJECT_ID',undefined],['SPEAKING_OWNER_SUBJECT_ID','sub_1'],['SPEAKING_OWNER_OPENAI_PROJECT','project-1'],['SPEAKING_OWNER_OPENAI_PROJECT',undefined],
    ['SPEAKING_OWNER_PER_DAY','0'],['SPEAKING_OWNER_PER_DAY','1.5'],['SPEAKING_OWNER_PER_DAY',undefined],
  ]) assert.equal(ownerPilot({...pilotEnv,[key]:value}),null,key+'='+value);
});

test('eligibility needs the exact visible adult profile and an active Hub account with a verified real address',async t=>{
  const db=await setup(t);
  const pilot=ownerPilot(pilotEnv);
  assert.equal(await ownerEligible(db,pilot,pilotEnv),true);
  assert.equal(await ownerEligible(db,pilot,{...pilotEnv,HOUSEHOLD_LEGACY_PROFILE_IDS:''}),false,'invisible legacy profile');
  assert.equal(await ownerEligible(db,{...pilot,account:other},pilotEnv),false,'configured account is a profile without a verified address');
  const sqlCases=[
    ["UPDATE learner_settings SET role='child' WHERE user_id=?",[owner]],
    ["INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,'t')",[other,owner,other]],
    ["UPDATE user SET email_verified=0 WHERE id=?",[owner]],
    ["UPDATE user SET status='disabled' WHERE id=?",[owner]],
    ["UPDATE user SET email='profile+x@local.invalid' WHERE id=?",[owner]],
    ["UPDATE user SET email='' WHERE id=?",[owner]],
    ["UPDATE user SET role='guardian' WHERE id=?",[owner]],
    ["DELETE FROM learner_settings WHERE user_id=?",[owner]],
  ];
  for (const [sql,params] of sqlCases) {
    db.sqlite.exec('SAVEPOINT x');
    db.sqlite.prepare(sql).run(...params);
    assert.equal(await ownerEligible(db,pilot,pilotEnv),false,sql);
    db.sqlite.exec('ROLLBACK TO x');db.sqlite.exec('RELEASE x');
  }
  assert.equal(await ownerEligible(db,pilot,pilotEnv),true);
  // The owner has never set a usable password; the e-mail code does not need one.
  db.sqlite.prepare('DELETE FROM account').run();
  assert.equal(await ownerEligible(db,pilot,pilotEnv),true);
});

test('a separate household profile can be the owner profile only when the configured account is eligible too',async t=>{
  const db=await setup(t);
  const env={...pilotEnv,SPEAKING_OWNER_PROFILE_ID:other};
  const pilot=ownerPilot(env);
  assert.equal(await ownerEligible(db,pilot,env),true);
  db.sqlite.prepare("UPDATE user SET email_verified=0 WHERE id=?").run(owner);
  assert.equal(await ownerEligible(db,pilot,env),false);
});

test('step-up cookie is short-lived, path-scoped, HttpOnly and bound to profile, account, project and secret',async t=>{
  const db=await setup(t);
  const pilot=ownerPilot(pilotEnv);
  const issued=await issueOwnerStepUp(db,secret,pilot,true,anyScope,startAt);
  assert.match(issued,new RegExp('^'+OWNER_COOKIE+'=[^;]+; Path=/api; HttpOnly; SameSite=Strict; Max-Age=900; Secure$'));
  const header=cookieHeader(issued);
  assert.match(await ownerPermitHash(db,header,secret,pilot,owner,startAt+1),/^[a-f0-9]{64}$/);
  assert.equal(await ownerPermitHash(db,header,secret,pilot,other,startAt+1),null,'another profile on the same browser');
  assert.equal(await ownerPermitHash(db,header,secret,pilot,owner,startAt+OWNER_STEP_UP_MS),null,'expired');
  assert.equal(await ownerPermitHash(db,header,secret,pilot,owner,startAt-OWNER_STEP_UP_MS),null,'issued in the future');
  assert.equal(await ownerPermitHash(db,header,'t'.repeat(40),pilot,owner,startAt+1),null,'rotated secret');
  assert.equal(await ownerPermitHash(db,header,secret,{...pilot,project:'proj_OtherProject01'},owner,startAt+1),null,'project changed');
  assert.equal(await ownerPermitHash(db,header,secret,{...pilot,account:'usr_other'},owner,startAt+1),null,'account changed');
  assert.equal(await ownerPermitHash(db,header.replace(/.$/,c=>c==='A'?'B':'A'),secret,pilot,owner,startAt+1),null,'tampered');
  assert.equal(await ownerPermitHash(db,null,secret,pilot,owner,startAt+1),null);
  // A signed profile cookie value for the owner is never accepted as a step-up.
  const {signValue}=await import('../lib/household.ts');
  assert.equal(await ownerPermitHash(db,OWNER_COOKIE+'='+encodeURIComponent(await signValue(secret,owner)),secret,pilot,owner,startAt+1),null);
  assert.equal(clearOwnerStepUp(false),OWNER_COOKIE+'=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0');
});

test('the legacy owner retains their scoped access and the shared household flags cannot authorize a call',async t=>{
  const db=await setup(t);
  assert.deepEqual(await speakingAccess(db,pilotEnv,owner),{quota:{owner:2,total:2},owner:true,subject:ownerSubject});
  // Exactly one notebook: another notebook of the same owner has no call.
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES('sub_cccccccccccccccccccc',?,'Sổ tiếng Đức khác','skill','active','language','de-DE',?,'t','t')`).run(owner,owner);
  assert.equal(await readySpeakingLocale(db,pilotEnv,owner,ownerSubject),'de-DE');
  assert.equal(await readySpeakingLocale(db,pilotEnv,owner,'sub_cccccccccccccccccccc'),null);
  assert.equal(await speakingAccess(db,pilotEnv,other),null);
  assert.equal(await speakingAccess(db,{...pilotEnv,SPEAKING_OWNER_PILOT:'false'},owner),null);
  assert.equal(await readySpeakingLocale(db,pilotEnv,owner,ownerSubject),'de-DE');
  assert.equal(await readySpeakingLocale(db,pilotEnv,other,otherSubject),null);
  assert.equal(await readySpeakingLocale(db,{...pilotEnv,SPEAKING_ROOM:undefined},owner,ownerSubject),null);
  assert.equal(await canStartSpeaking(db,pilotEnv,other,'2026-12-10'),false);
  assert.equal(await canStartSpeaking(db,pilotEnv,owner,'2026-12-10'),true);
  assert.equal(await speakingAccess(db,householdEnv,other),null);
  assert.equal(await ownerCallState(db,householdEnv,owner,new Request('https://fixture.test'),ownerSubject),null,'household path needs no owner step-up');
  assert.deepEqual(await ownerCallState(db,pilotEnv,owner,new Request('https://fixture.test'),ownerSubject),{steppedUp:false,signedIn:false,ready:false,audioFeedback:false});
  assert.equal(await ownerCallState(db,pilotEnv,other,new Request('https://fixture.test'),otherSubject),null);
  const stepUp=cookieHeader(await issueOwnerStepUp(db,secret,ownerPilot(pilotEnv),true,anyScope));
  assert.deepEqual(await ownerCallState(db,pilotEnv,owner,new Request('https://fixture.test',{headers:{cookie:stepUp}}),ownerSubject),{steppedUp:true,signedIn:false,ready:true,audioFeedback:false});
});

test('owner admission needs step-up and the consent persisted in Settings; everyone else is refused before any call row',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const count=()=>db.sqlite.prepare('SELECT count(*) AS n FROM speaking_calls').get().n;
  await assert.rejects(admitSpeakingCall(db,pilotEnv,other,start(otherSubject,{ownerConsent:consent}),startAt,{permit}),{status:503});
  await assert.rejects(admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt),{status:403,code:'owner_step_up'});
  // A per-call flag is no substitute for Settings: without a current grant even a request carrying it is refused.
  await withdrawOwnerConsent(db,ownerPilot(pilotEnv));
  await assert.rejects(admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt,{permit}),{status:503});
  assert.equal(count(),0);
  await grantConsentRow(db,ownerPilot(pilotEnv));
  assert.throws(()=>start(ownerSubject,{ownerConsent:{microphone:true,retention:'zero-data-retention'}}));
  assert.throws(()=>start(ownerSubject,{ownerConsent:{microphone:false,retention:'openai-standard-30d'}}));
  assert.throws(()=>start(ownerSubject,{ownerConsent:{...consent,recording:true}}));
  await assert.rejects(admitSpeakingCall(db,pilotEnv,owner,start(otherSubject,{ownerConsent:consent}),startAt,{permit}),{status:404},
    'the owner cannot open another profile’s notebook');
  assert.equal(count(),0);
  const first=await admitSpeakingCall(db,pilotEnv,owner,start(),startAt,{permit});
  assert.equal(first.created,true);
  assert.equal(first.call.learner_id,owner);
  await finishSpeakingControl(db,owner,first.call.id,'closed');
  await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt+1000,{permit}).then(({call})=>finishSpeakingControl(db,owner,call.id,'closed'));
  await assert.rejects(admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt+2000,{permit}),{status:429},'daily owner cap');
  assert.equal(count(),2);
});

class FixtureSocket extends EventTarget {
  send(raw){
    const command=JSON.parse(raw);
    if (command.type==='session.input_audio.mute' || command.type==='session.input_audio.unmute')
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:command.type+'d',client_event_id:command.event_id,event_id:'fresh-synthetic-response'})}));
  }
  close(){}
  accept(){}
}
function roomStorage() {
  const values=new Map();
  let tail=Promise.resolve();
  return {
    storage:{
      async get(key){return structuredClone(values.get(key));},
      async put(key,value){values.set(key,structuredClone(value));},
      async setAlarm(){},async deleteAlarm(){},
    },
    blockConcurrencyWhile(callback){const step=tail.then(callback);tail=step.catch(()=>{});return step;},
    waitUntil(){},
  };
}

test('the call room re-checks owner access with synthetic transport and never dispatches for anyone else',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const created=[];
  const fake={
    async create(){created.push('create');return {id:'live_synthetic',answer:offer};},
    async attach(){return new FixtureSocket();},
    async hangup(){return true;},
  };
  const send=(env,learner,id,action,extra={})=>new SpeakingCallRoom(roomStorage(),{...env,DB:db},()=>fake,()=>startAt+10)
    .fetch(new Request('https://speaking-room.internal/control',{method:'POST',body:JSON.stringify({id,learner,action,...extra})}));
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt,{permit});
  const opened=await send(pilotEnv,owner,call.id,'connect',{generation:0,offer,ownerPermit:permit});
  assert.equal(opened.status,200);
  assert.equal((await opened.json()).answer,offer);
  assert.deepEqual(created,['create']);
  // A row for another profile (e.g. left over from an earlier household rollout) cannot reach the provider.
  db.sqlite.prepare(`INSERT INTO speaking_calls(id,learner_id,subject_id,assignment_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status)
    SELECT 'sp_00000000000000000001',?,?,NULL,'synthetic-request','h',scenario,2,learning_day,started_at,deadline_at,'open' FROM speaking_calls WHERE id=?`)
    .run(other,otherSubject,call.id);
  const refused=await send(pilotEnv,other,'sp_00000000000000000001','connect',{generation:0,offer});
  assert.equal(refused.status,403);
  // Turning the pilot off fences the owner's next connection too.
  const fenced=await send({...pilotEnv,SPEAKING_OWNER_PILOT:'false'},owner,call.id,'connect',{generation:0,offer});
  assert.equal(fenced.status,403);
  assert.deepEqual(created,['create']);
  assert.equal((await readCall(db,other,'sp_00000000000000000001')).status,'open');
});

async function makePermit(db,at=startAt) {
  const pilot=ownerPilot(pilotEnv);
  const cookie=cookieHeader(await issueOwnerStepUp(db,secret,pilot,true,anyScope,at));
  return await ownerPermitHash(db,cookie,secret,pilot,owner,at);
}

test('reconnect, captions and in-flight release are fenced by current permit and exact profile',async t=>{
  const db=await setup(t);
  const pilot=ownerPilot(pilotEnv);
  const cookie=cookieHeader(await issueOwnerStepUp(db,secret,pilot,true,anyScope,startAt));
  const permit=await ownerPermitHash(db,cookie,secret,pilot,owner,startAt+1);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt,{permit});
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,startAt+2,permit),true);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,startAt+2),false);
  assert.equal(await canReconnectSpeaking(db,householdEnv,call,startAt+2,permit),false,'cannot fall back to household');
  assert.equal(await revokeOwnerStepUp(db,null,secret),null,'different browser cannot revoke');
  let creates=0,stops=0;
  let revokeOnAttach=false;
  const fake={
    async create(){creates++;return {id:'live_synthetic'+creates,answer:offer};},
    async attach(){if(revokeOnAttach)await revokeOwnerStepUp(db,cookie,secret);return new FixtureSocket();},
    async hangup(){stops++;return true;},
  };
  const room=new SpeakingCallRoom(roomStorage(),{...pilotEnv,DB:db},()=>fake,()=>startAt+3);
  const send=(action,ownerPermit,learner=owner,generation=0)=>room.fetch(new Request('https://speaking-room.internal/control',{
    method:'POST',body:JSON.stringify({id:call.id,learner,action,generation,offer,ownerPermit}),
  }));
  assert.equal((await send('connect',permit,other)).status,404);
  assert.equal((await send('connect')).status,403);
  assert.equal((await send('captions')).status,403);
  assert.equal((await send('connect',permit)).status,200);
  assert.equal((await send('reconnect',undefined,owner,1)).status,403);
  assert.equal((await send('captions',undefined,owner,1)).status,403);
  assert.deepEqual([creates,stops],[1,0]);
  revokeOnAttach=true;
  const fenced=await send('reconnect',permit,owner,1);
  assert.equal(fenced.status,503);
  assert.equal((await fenced.json()).answer,undefined);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,startAt+4,permit),false);
  assert.equal((await send('captions',permit,owner,2)).status,403);
  assert.equal((await send('end')).status,200,'close-only stays available');
  assert.deepEqual([creates,stops],[2,2]);
});

test('same profile with a replacement permit cannot reopen an older call',async t=>{
  const db=await setup(t);
  const original=await makePermit(db);
  const input=start(ownerSubject,{ownerConsent:consent});
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,input,startAt,{permit:original});
  const replacement=await makePermit(db,startAt+1);
  assert.notEqual(original,replacement);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,startAt+2,original),false);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,startAt+2,replacement),false);
  await assert.rejects(admitSpeakingCall(db,pilotEnv,owner,input,startAt+2,{permit:replacement}),{status:403});
});

test('fresh sideband control ignores a replay and does not rely on session.started',async ()=>{
  const {confirmLiveSideband}=await import('../lib/speaking/live.ts');
  const socket=new EventTarget();
  const commands=[];
  const frame=(message)=>socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}));
  socket.send=(raw)=>{
    const cmd=JSON.parse(raw);
    commands.push(cmd);
    frame({type:'session.started',session:{id:'older'},event_id:'replay-start'});
    frame({type:cmd.type+'d',client_event_id:'replay-client',event_id:'replay-server'});
    queueMicrotask(()=>frame({type:cmd.type+'d',client_event_id:cmd.event_id,event_id:'fresh-server-'+commands.length}));
  };
  assert.equal(await confirmLiveSideband(socket,AbortSignal.timeout(200)),true);
  assert.deepEqual(commands.map(c=>c.type),['session.input_audio.mute','session.input_audio.unmute']);
  assert.notEqual(commands[0].event_id,commands[1].event_id);

  const stillOnlyReplays=new EventTarget();
  const limit=new AbortController();
  stillOnlyReplays.send=()=>queueMicrotask(()=>{
    stillOnlyReplays.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'session.input_audio.muted',client_event_id:'old',event_id:'old'})}));
    limit.abort();
  });
  assert.equal(await confirmLiveSideband(stillOnlyReplays,limit.signal),false);
});

test('scoped create and cleanup intentionally use the existing production key and reject rotation or a different project',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt,{permit});
  const {scopedCallCredential}=await import('../lib/speaking/store.ts');
  assert.equal(await scopedCallCredential(pilotEnv,call),pilotEnv.OPENAI_API_KEY);
  assert.equal(await scopedCallCredential({...pilotEnv,SPEAKING_OWNER_PILOT:'false'},call),pilotEnv.OPENAI_API_KEY,'keep cleanup after kill');
  for(const rotated of [
    {...pilotEnv,OPENAI_API_KEY:undefined},
    {...pilotEnv,OPENAI_API_KEY:'synthetic-rotated-key'},
    {...pilotEnv,SPEAKING_OWNER_OPENAI_PROJECT:'proj_DifferentProject01'},
  ]) {
    assert.equal(await scopedCallCredential(rotated,call),null);
    assert.equal(await canReconnectSpeaking(db,rotated,call,startAt+3,permit),false);
  }
  const credentials=[];
  const room=new SpeakingCallRoom(roomStorage(),{...pilotEnv,DB:db},(key,_fetcher,strict)=>{
    credentials.push({key,strict});
    return {
      async create(){return {id:'live_synthetic',answer:offer};},
      async attach(){return new FixtureSocket();},
      async hangup(){return true;},
    };
  },()=>startAt+3);
  const send=(action,ownerPermit)=>room.fetch(new Request('https://speaking-room.internal/control',{
    method:'POST',body:JSON.stringify({id:call.id,learner:owner,action,generation:0,offer,ownerPermit}),
  }));
  assert.equal((await send('connect',permit)).status,200);
  assert.equal((await send('end')).status,200);
  assert.ok(credentials.length>=3);
  assert.ok(credentials.every(v=>v.key===pilotEnv.OPENAI_API_KEY && v.strict));
});

test('unproven scoped transport does not release SDP and retains known handle for closing',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject,{ownerConsent:consent}),startAt,{permit});
  const stops=[];
  const room=new SpeakingCallRoom(roomStorage(),{...pilotEnv,DB:db},()=>({
    async create(){return {id:'live_synthetic',answer:offer};},
    async attach(){
      const socket=new FixtureSocket();
      socket.send=(raw)=>{const cmd=JSON.parse(raw);socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({
        type:'error',error:{client_event_id:cmd.event_id}
      })}));};
      return socket;
    },
    async hangup(id){stops.push(id);return true;},
  }),()=>startAt+3);
  const response=await room.fetch(new Request('https://speaking-room.internal/control',{
    method:'POST',body:JSON.stringify({id:call.id,learner:owner,action:'connect',generation:0,offer,ownerPermit:permit}),
  }));
  assert.equal(response.status,503);
  assert.equal((await response.json()).answer,undefined);
  assert.deepEqual(stops,['live_synthetic']);
  assert.equal((await readCall(db,owner,call.id)).status,'closed');
});

test('switching Speaking off mid-call fences the live call; the delivery numbers arrive once and only as numbers',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  let stops=0;
  const fake={
    async create(){return {id:'live_synthetic',answer:offer};},
    async attach(){return new FixtureSocket();},
    async hangup(){stops++;return true;},
  };
  const storage=roomStorage();
  let now=startAt+10;
  const room=new SpeakingCallRoom(storage,{...pilotEnv,DB:db},()=>fake,()=>now);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject),startAt,{permit});
  const send=(action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner:owner,action,generation:0,offer,ownerPermit:permit,...extra})}));
  assert.equal((await send('connect')).status,200);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,now,permit),true);

  // "Tắt Bài Nói" on another device: the next reconnect, captions or transcript request is refused, closing still works.
  await withdrawOwnerConsent(db,ownerPilot(pilotEnv),now);
  assert.equal(await canReconnectSpeaking(db,pilotEnv,call,now,permit),false);
  assert.equal((await send('reconnect',{generation:1})).status,403);
  assert.equal((await send('captions')).status,403);
  assert.equal((await send('transcript')).status,403);
  const delivery={version:1,enough:false,speechMs:2000,turns:1,latencyMs:null,pauses:0,longestPauseMs:null,pitchRangeSt:null,ends:null,syllablesPerSecond:null};
  assert.equal((await send('end',{delivery})).status,200);
  assert.equal(stops,1);
  assert.equal((await storage.storage.get('call')).delivery,undefined,'nothing is accepted after the scope ended');
});

test('with consent current, the room keeps one valid delivery summary and the transcript is never written to D1',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const fake={async create(){return {id:'live_synthetic',answer:offer};},async attach(){return new FixtureSocket();},async hangup(){return true;}};
  const storage=roomStorage();
  const room=new SpeakingCallRoom(storage,{...pilotEnv,DB:db},()=>fake,()=>startAt+10);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject),startAt,{permit});
  const send=(action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner:owner,action,generation:0,offer,ownerPermit:permit,...extra})}));
  assert.equal((await send('connect')).status,200);
  const delivery={version:1,enough:true,speechMs:14560,turns:4,latencyMs:520,pauses:0,longestPauseMs:null,pitchRangeSt:4.4,
    ends:{fall:4,rise:0,level:0},syllablesPerSecond:4.9};
  assert.equal((await send('transcript')).status,409,'no transcript while the call is live');
  assert.equal((await send('end',{delivery:{...delivery,transcript:'Guten Tag'}})).status,200);
  assert.equal((await storage.storage.get('call')).delivery,undefined,'a summary with extra fields is rejected');
  assert.equal((await send('end',{delivery})).status,200);
  assert.equal((await send('end',{delivery:{...delivery,speechMs:20000}})).status,200);
  assert.deepEqual((await storage.storage.get('call')).delivery,delivery,'accepted once');
  const row=db.sqlite.prepare('SELECT * FROM speaking_calls WHERE id=?').get(call.id);
  for (const value of Object.values(row)) if (typeof value==='string') assert.doesNotMatch(value,/Guten Tag/);
});

test('captions off, 110 fragments: the post-call transcript keeps the opening sentence and the words said at Hang Up',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  const sockets=[];
  const fake={async create(){return {id:'live_synthetic',answer:offer};},async attach(){const s=new FixtureSocket();sockets.push(s);return s;},async hangup(){return true;}};
  let now=startAt+10;
  const room=new SpeakingCallRoom(roomStorage(),{...pilotEnv,DB:db},()=>fake,()=>now);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject),startAt,{permit});
  const send=(action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner:owner,action,generation:0,offer,ownerPermit:permit,...extra})}));
  assert.equal((await send('connect')).status,200);
  const delta=(n,who,text,at)=>sockets.at(-1).dispatchEvent(new MessageEvent('message',{data:JSON.stringify({
    type:who==='learner' ? 'session.input_transcript.delta' : 'session.output_transcript.delta',event_id:'evt_'+n,delta:text,start_ms:at,end_ms:at+200})}));
  // The opening sentence (synthetic learner "Dreamer"), then 108 more deltas. The page never asks for live captions.
  delta(0,'learner','Guten Tag, ',1000);
  delta(1,'learner','ich heiße Dreamer.',1200);
  for (let n=2;n<110;n++) delta(n,n%2 ? 'bot' : 'learner',` Satz ${n}.`,2000+n*1500);
  delta(4,'learner',' doppelt',9000);
  // Hang Up; the last words arrive one second after the close (inside the tail); a stray delta after it does not count.
  assert.equal((await send('end')).status,200);
  const closed=await (await send('status')).json();
  assert.equal(closed.phase,'closed',JSON.stringify(closed));
  now+=1000;
  delta(200,'learner',' Tschüss!',170_000);
  // The grade is saved for the same call; saving does not clear the transcript.
  const saved=await saveSpeakingResult(db,await readCall(db,owner,call.id),emptySpeakingEvidence(),null,false,new Date(now));
  assert.equal(saved.level,'insufficient');
  const first=await (await send('transcript')).json();
  assert.equal(first.lines[0].who,'learner');
  assert.equal(first.lines[0].text,'Guten Tag, ich heiße Dreamer.','the opening sentence survives past 96 fragments');
  assert.deepEqual(first.lines.at(-1),{who:'learner',text:'Tschüss!'},'the words at Hang Up are there');
  assert.equal(first.lines.filter(line=>/doppelt/.test(line.text)).length,0,'a repeated event ID is kept once');
  assert.equal(first.lines.reduce((n,line)=>n+(line.text.match(/Satz/g)?.length ?? 0),0),108);
  assert.deepEqual(first.coverage,{truncated:false,gaps:0,settling:true},'asked inside the tail: may still be missing last words');
  now+=3000;
  delta(201,'learner',' zu spät',171_000);
  const sealed=await (await send('transcript')).json();
  assert.deepEqual(sealed.coverage,{truncated:false,gaps:0,settling:false});
  assert.deepEqual(sealed.lines,first.lines,'nothing after the tail');
  for (const value of Object.values(db.sqlite.prepare('SELECT * FROM speaking_calls WHERE id=?').get(call.id)))
    if (typeof value==='string') assert.doesNotMatch(value,/Dreamer|Satz/,'no transcript text in D1');
  assert.doesNotMatch(JSON.stringify(db.sqlite.prepare('SELECT * FROM speaking_history').all()),/Dreamer|Satz/);
  now+=120_000;
  assert.equal((await send('transcript')).status,409,'gone after about two minutes');
});

test('the transcript buffer is bounded with the opening first, and reports reconnect gaps and room restarts',()=>{
  const buffer=new TranscriptBuffer();
  buffer.begin(1);
  const f=(id,at,text,who='learner')=>({id,who,at,end:at+100,text});
  assert.equal(buffer.add(1,f('a',0,'Erster Satz.'),0),true);
  for (let n=0;n<maxTranscriptFragments+5;n++) buffer.add(1,f('n'+n,1000+n*10,' x'),0);
  assert.equal(buffer.coverage(0).truncated,true);
  assert.equal(buffer.lines()[0].text.startsWith('Erster Satz.'),true,'the opening has precedence over later words');
  const reconnect=new TranscriptBuffer();
  reconnect.begin(1);
  reconnect.add(1,f('a',500,'Vor dem Wechsel.'),0);
  reconnect.begin(2);
  assert.equal(reconnect.add(1,f('late',900,' alt'),0),false,'a delta from the replaced session is dropped');
  reconnect.add(2,f('a',100,'Nach dem Wechsel.'),0);
  assert.deepEqual(reconnect.lines().map(l=>l.text),['Vor dem Wechsel.','Nach dem Wechsel.'],'sessions stay in order although offsets restart');
  assert.equal(reconnect.coverage(0).gaps,1);
  const restarted=new TranscriptBuffer();
  restarted.begin(2);
  assert.equal(restarted.coverage(0).gaps,1,'a room restarted mid-call says the earlier part is missing');
});

test('the 5-minute deadline closes a live call from the room alarm alone and the call counts exactly once',async t=>{
  const db=await setup(t);
  const permit=await makePermit(db);
  let stops=0;
  const fake={async create(){return {id:'live_synthetic',answer:offer};},async attach(){return new FixtureSocket();},async hangup(){stops++;return true;}};
  let now=startAt+10;
  const room=new SpeakingCallRoom(roomStorage(),{...pilotEnv,DB:db},()=>fake,()=>now);
  const {call}=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject),startAt,{permit});
  const send=action=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner:owner,action,generation:0,offer,ownerPermit:permit})}));
  assert.equal((await send('connect')).status,200);
  const used=()=>db.sqlite.prepare("SELECT count(*) AS n FROM speaking_calls WHERE learner_id=? AND learning_day=?").get(owner,call.learning_day).n;
  assert.equal(used(),1);
  // The learner does nothing (no Hang Up, page still open). At 5:00 the room's own alarm ends the call.
  assert.equal(call.deadline_at-call.started_at,300_000);
  now=call.deadline_at+1;
  await room.alarm();
  assert.equal(stops,1,'the provider session is hung up');
  assert.equal((await readCall(db,owner,call.id)).status,'closed');
  // Later alarms, a late Hang Up and status reads change nothing and count nothing.
  now+=5000;
  await room.alarm();
  assert.equal((await send('end')).status,200);
  assert.equal((await (await send('status')).json()).phase,'closed');
  assert.equal(stops,1);
  assert.equal(used(),1,'one call, one count');
  // The next Start is a new, separately counted call; the quota is per Berlin day.
  const next=await admitSpeakingCall(db,pilotEnv,owner,start(ownerSubject),now,{permit});
  assert.notEqual(next.call.id,call.id);
  assert.equal(used(),2);
});
