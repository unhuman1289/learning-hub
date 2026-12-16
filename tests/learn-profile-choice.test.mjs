import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { memoryDb } from './d1-adapter.mjs';
import { householdSessionKey, signValue } from '../lib/household.ts';
import { sha256Hex } from '../lib/hash.ts';
import { changeDeclarationContext, selectionDigest } from '../lib/speaking/self-declaration-context.ts';
import { sameAccountPersonalGuard } from '../lib/auth/same-account-personal.ts';
import { issueOwnerStepUp, ownerPermitHash } from '../lib/speaking/owner.ts';
import { enrollmentGuard, issueProfileDevice } from '../lib/speaking/owner-device.ts';
import { showOwnerProfile } from '../lib/subjects/learn-profile-choice.ts';

const env = globalThis.choiceFixture = {};
const hooks = registerHooks({ resolve(name,ctx,next) {
  if (name==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.choiceFixture',ctx);
  if (name==='next/headers') return next('data:text/javascript,export const headers=()=>{throw Error()}',ctx);
  try { return next(name,ctx); } catch (e) {
    if (e.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(name) && !/\.[a-z]+$/i.test(name)) return next(name+'.ts',ctx);
    throw e;
  }
}});
const route = await import('../app/api/subjects/[id]/learn-profile/route.ts');
const identity = await import('../app/api/subjects/[id]/learn-profile/identity/route.ts');
const profiles = await import('../app/api/profiles/route.ts');
hooks.deregister();
const owner='synthetic-owner', other='proxy';
const a='sub_'+'a'.repeat(20), b='sub_'+'b'.repeat(20), third='sub_'+'c'.repeat(20);
const commit='1'.repeat(40), inactive='2'.repeat(32), active='3'.repeat(32), epoch='4'.repeat(32);
const secret='fixture-key-'.repeat(4), origin='https://home.example.test';
const cookiePair = header => header.split(';')[0];
async function setup(t,role='admin',verified=true) {
  const db=memoryDb({through:'0089'});
  t.after(()=>db.sqlite.close());
  const sql=db.sqlite;
  for (const key of Object.keys(env)) delete env[key];
  Object.assign(env,{ DB:db, ENVIRONMENT:'production', DEPLOYMENT_ID:'learning-hub-production', APP_COMMIT:commit,
    PROFILE_COOKIE_SECRET:secret, RESEND_API_KEY:'synthetic', EMAIL_FROM:'test@example.test', HOUSEHOLD_GATE:'passphrase', HOUSEHOLD_LEGACY_PROFILE_IDS:owner+','+other,
    NOTEBOOK_LEARN_PROFILE_ACTIVATION:active,
    NOTEBOOK_LEARN_PROFILE_CHOICE:['learning-hub-production',commit,owner,owner,'self-v1',inactive,epoch].join(':') });
  for (const id of [owner,other]) {
    sql.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,1,?,'active',1)")
      .run(id,id,id+'@example.test',id===owner?role:'admin');
    sql.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role) VALUES(?,45,'t','adult')").run(id);
  }
  sql.prepare('INSERT INTO notebook_learn_activations(deployment_id,activation_id) VALUES(?,?)').run(env.DEPLOYMENT_ID,inactive);
  for (const id of [a,b,third]) {
    sql.prepare("INSERT INTO subjects(id,learner_id,title,template,status,source_scope,created_by,created_at,updated_at) VALUES(?,?,?,'skill','active','supplemental',?,'t','t')").run(id,owner,id,owner);
    if (id!==third) sql.prepare("INSERT INTO notebook_learn_epochs VALUES(?,?,1,lower(hex(randomblob(16))))").run(id,epoch);
  }
  const house='lh_house='+await signValue(secret,'house:'+(Date.now()+86400000));
  const mail=[];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(String(url),'https://api.resend.com/emails');
    mail.push(JSON.parse(options.body));
    return new Response('{}',{status:200});
  });
  const manage='lh_manage='+await signValue(secret,String(Math.floor(Date.now()/1000)+3600));
  const profile=async id=>'lh_profile='+await signValue(secret,id);
  const base=[house,manage,await profile(owner)].join('; ');
  let cookies=base, device='';
  const email=async (id,body,opts={})=>{
    const req=new Request(origin+'/api/subjects/'+id+'/learn-profile/identity'+(opts.query??''),{method:'POST',
      headers:{origin:opts.origin??origin,cookie:opts.cookies??cookies,'X-LH-Profile':opts.actor??owner,'Content-Type':'application/json'},
      body:JSON.stringify(body)});
    const result=await identity.POST(req,{params:Promise.resolve({id})});
    if (result.ok && !opts.cookies) {
      device=cookiePair(result.headers.get('set-cookie'));
      cookies=base+'; '+device;
    }
    return result;
  };
  const code=()=>mail.at(-1).text.match(/\d{6}/)[0];
  const authenticate=async id=>{
    const sent=await email(id,{send:true});
    assert.equal(sent.status,200,await sent.text());
    const confirmed=await email(id,{code:code()});
    assert.equal(confirmed.status,200,await confirmed.text());
  };
  if(verified) await authenticate(a);
  const call=async (id,method='GET',body,opts={})=>{
    const req=new Request(origin+'/api/subjects/'+id+'/learn-profile'+(opts.query??''),{method,
      headers:{origin,cookie:opts.cookies??cookies,'X-LH-Profile':opts.actor??owner,'Content-Type':'application/json'},
      ...(body && {body:JSON.stringify(body)})});
    return route[method](req,{params:Promise.resolve({id})});
  };
  const visible=id=>showOwnerProfile(db,env,new Request(origin,{headers:{cookie:cookies}}),
    {id:owner,role:'admin',profileMode:true},{id,learner_id:owner});
  return {db,sql,call,visible,get cookies(){return cookies},manage,device,profile,email,mail,code,authenticate,base,house};
}

for (const role of ['admin','learner']) test('one verified '+role+' owner chooses explicitly and the other tab loses the pilot',async t=>{
  const {sql,call,visible,cookies,manage,authenticate}=await setup(t,role);
  assert.deepEqual(await Promise.all([a,b,third].map(visible)),[true,true,false]);
  const first=await (await call(a)).json(), second=await (await call(b,'GET',null,{cookies:cookies.replace(manage,'')})).json();
  for (const state of [first,second]) {
    assert.equal(state.choosing,true);
    assert.deepEqual([state.optedIn,state.authorAvailable,state.weeklyAvailable,state.assessment.scoredAttempts],[false,false,false,0]);
  }
  assert.equal((await (await call(a,'POST',first)).json()).status,'disabled');
  assert.equal((await call(b,'PATCH',{...first,optedIn:true})).status,409);
  assert.equal((await call(a,'PATCH',{...first,optedIn:true,weekly:true})).status,400);
  assert.equal((await call(a,'PATCH',{...first,optedIn:true,authorAllowed:true})).status,400);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,0);
  const results=await Promise.all([call(b,'PATCH',{...second,optedIn:true}),call(a,'PATCH',{...first,optedIn:true})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  const winner=results[0].ok?b:a, loser=winner===a?b:a;
  const on=await results.find(r=>r.ok).json();
  assert.equal(on.optedIn,true);
  assert.deepEqual(await Promise.all([winner,loser].map(visible)),[true,false]);
  assert.equal(sql.prepare('SELECT subject_id FROM notebook_learn_activations ORDER BY sequence DESC').get().subject_id,winner);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,1);
  assert.equal((await (await call(winner,'POST',on)).json()).status,'insufficient_evidence');
  const off=await (await call(winner,'PATCH',{...on,optedIn:false})).json();
  assert.equal(off.optedIn,false);
  assert.equal((await call(loser,'PATCH',{...(loser===a?first:second),optedIn:true})).status,409);
  assert.equal((await call(winner,'PATCH',{...on,optedIn:true})).status,409);
  const renewed=await (await call(winner,'PATCH',{...off,optedIn:true})).json();
  const next='5'.repeat(32);
  sql.prepare('INSERT INTO notebook_learn_activations(deployment_id,activation_id,previous_id) VALUES(?,?,?)').run(env.DEPLOYMENT_ID,next,active);
  assert.equal(await visible(winner),false);
  assert.equal((await call(winner,'POST',renewed)).status,409);
  env.NOTEBOOK_LEARN_PROFILE_CHOICE=env.NOTEBOOK_LEARN_PROFILE_CHOICE.replace(inactive,next);
  env.NOTEBOOK_LEARN_PROFILE_ACTIVATION='6'.repeat(32);
  assert.equal((await call(winner)).status,404);
  sql.exec("UPDATE verification SET updated_at=updated_at-61000 WHERE id LIKE 'lh-profile-email-v2:limit:%'");
  await authenticate(winner);
  assert.equal((await (await call(winner)).json()).optedIn,false);
  assert.equal((await call(winner,'PATCH',renewed)).status,409);
  assert.equal(sql.prepare('SELECT role FROM user WHERE id=?').get(owner).role,role);
});

test('management, stale proof, other profiles and unapproved books cannot opt in',async t=>{
  const {sql,call,cookies,profile,device,visible}=await setup(t);
  const input={...await (await call(a)).json(),optedIn:true};
  const proxy=cookies.replace(await profile(owner),await profile(other));
  for (const options of [{cookies:proxy,actor:other,query:'?learner='+owner},{cookies:cookies.replace(device,'')},
    {query:'?learner='+other},{cookies:cookies.replace('lh_house=','unrelated=')}]) {
    assert.equal((await call(a,'PATCH',input,options)).status,404);
  }
  assert.equal((await call(a,'PATCH',input,{actor:other})).status,403);
  for (const patch of ["source_scope='notebook'","sensitivity='clinical'","sensitivity='child_dev'",
    "created_by='proxy'","status='paused'","legacy_track='Deutsch'","source_scope_review_pending=1"]) {
    sql.exec('SAVEPOINT eligibility');
    sql.prepare('UPDATE subjects SET '+patch+' WHERE id=?').run(a);
    assert.equal(await visible(a),false);
    assert.equal((await call(a,'PATCH',input)).status,404);
    sql.exec('ROLLBACK TO eligibility; RELEASE eligibility');
  }
  for(const statement of ["INSERT INTO guardians VALUES('proxy','synthetic-owner','proxy','t')","UPDATE learner_settings SET role='child' WHERE user_id='synthetic-owner'",
    "UPDATE verification SET expires_at=1",
    "UPDATE user SET status='pending' WHERE id='synthetic-owner'"]) {
    sql.exec('SAVEPOINT identity');
    sql.exec(statement);
    assert.equal((await call(a,'PATCH',input)).status,statement.includes("status='pending'")?401:404);
    sql.exec('ROLLBACK TO identity; RELEASE identity');
  }
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_activations').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,0);
});

test('sign-in guidance is not consent, and revocation immediately before the D1 batch blocks the claim',async t=>{
  const {sql,call,cookies,manage,device,visible}=await setup(t);
  const book={id:a,learner_id:owner};
  const withoutProof=new Request(origin,{headers:{cookie:cookies.replace(manage,'').replace(device,'')}});
  assert.equal(await showOwnerProfile(env.DB,env,withoutProof,{id:owner,role:'learner',profileMode:true},book),'verify');
  assert.equal(await showOwnerProfile(env.DB,env,withoutProof,{id:other,role:'admin',profileMode:true},book),false);
  const input={...await (await call(a)).json(),optedIn:true};
  const run=env.DB.batch;
  env.DB.batch=statements=>{
    sql.exec('DELETE FROM verification');
    return run(statements);
  };
  assert.equal((await call(a,'PATCH',input)).status,409);
  assert.equal(await visible(a),'verify');
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_activations').get().n,1);
  assert.equal(sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,0);
});

test('private explicit delivery, no borrowed proof, purpose-only proof and one-time codes',async t=>{
  const f=await setup(t,'admin',false);
  assert.equal(await f.visible(a),'verify');
  assert.equal((await f.call(a,'GET',null,{cookies:f.base+'; lh_speaking_device='+'1'.repeat(64)})).status,404);
  for (const [id,body,opts] of [[third,{send:true},{}],[a,{send:true,to:'other@example.test'},{}],
    [a,{send:false},{}],[a,{send:true},{actor:other}],[a,{send:true},{query:'?learner='+owner}],
    [a,{send:true},{origin:'https://other.example.test'}],[a,{send:true},{cookies:f.base.replace(await f.profile(owner),await f.profile(other)),actor:other}]]) {
    assert.ok([403,404,400].includes((await f.email(id,body,opts)).status));
  }
  assert.equal(f.mail.length,0);
  const sent=await f.email(a,{send:true});
  assert.equal(sent.status,200);
  assert.deepEqual(await sent.json(),{verified:false});
  assert.match(sent.headers.get('set-cookie'),/HttpOnly; SameSite=Strict; Max-Age=600; Secure/);
  assert.equal(f.mail.length,1);
  assert.equal(f.mail[0].to,'synthetic-owner@example.test');
  assert.doesNotMatch(f.mail[0].text,/Nói|OpenAI|synthetic-owner|sub_/);
  assert.match(f.mail[0].subject,/Hồ sơ học/);
  const challenge=f.cookies, code=f.code();
  const raw=JSON.stringify(f.sql.prepare('SELECT * FROM verification').all());
  assert.doesNotMatch(raw,/@example.test|synthetic-owner/);
  assert.ok(!raw.includes('"'+code+'"'));
  const otherHouse='lh_house='+await signValue(secret,'house:'+(Date.now()+12345678));
  for (const cookies of [f.base,challenge.replace(f.house,otherHouse)]) {
    assert.equal((await f.email(a,{code},{cookies})).status,403);
  }
  assert.equal((await f.email(b,{code})).status,403);
  const responses=await Promise.all([f.email(a,{code}),f.email(a,{code})]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,403]);
  assert.equal((await f.email(a,{code},{cookies:challenge})).status,403);
  assert.equal((await f.call(a,'GET',null,{cookies:f.cookies.replace(f.house,otherHouse)})).status,404);
  assert.equal((await f.call(a)).status,200);
  assert.equal((await f.call(b)).status,200);
  for(const name of ['notebook_learn_profiles','notebook_learn_guidance','speaking_profile_verifications','speaking_profile_consents','speaking_owner_enrollments','speaking_owner_devices','speaking_owner_codes'])
    assert.equal(f.sql.prepare('SELECT count(*) n FROM '+name).get().n,0);
  const old=f.cookies;
  const leave=await profiles.POST(new Request(origin+'/api/profiles',{method:'POST',headers:{origin,cookie:old,'Content-Type':'application/json'},body:JSON.stringify({action:'leave'})}));
  assert.equal(leave.status,200);
  assert.equal((await f.call(a,'GET',null,{cookies:old})).status,404);
});

test('one-minute hold, rolling five sends per account, expired and replaced challenges, five guesses',async t=>{
  const f=await setup(t,'admin',false);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  assert.equal((await f.email(a,{send:true})).status,200);
  const old=f.cookies, oldCode=f.code();
  assert.equal((await f.email(b,{send:true})).status,429);
  now+=60001;
  assert.equal((await f.email(b,{send:true})).status,200);
  assert.equal((await f.email(a,{code:oldCode},{cookies:old})).status,403);
  const wrong=f.code()==='123456'?'000000':'123456';
  for(let n=0;n<5;n++) assert.equal((await f.email(b,{code:wrong})).status,403);
  assert.equal((await f.email(b,{code:f.code()})).status,403);
  now+=60001;
  assert.equal((await f.email(a,{send:true})).status,200);
  now+=600001;
  assert.equal((await f.email(a,{code:f.code()})).status,403);
  for(let n=0;n<2;n++){
    now+=60001;
    assert.equal((await f.email(a,{send:true})).status,200);
  }
  now+=60001;
  assert.equal((await f.email(b,{send:true})).status,429);
  assert.equal(f.mail.length,5);
  now+=3600001;
  assert.equal((await f.email(b,{send:true})).status,200);
});

test('a different account, placeholder email and legacy config cannot start verification',async t=>{
  const f=await setup(t,'learner',false);
  const ownPin=env.NOTEBOOK_LEARN_PROFILE_CHOICE;
  const proxyPin=ownPin.replace(':'+owner+':self-v1:',':'+other+':self-v1:');
  const otherCookies=f.base.replace(await f.profile(owner),await f.profile(other));
  env.NOTEBOOK_LEARN_PROFILE_CHOICE=proxyPin;
  assert.equal(await f.visible(a),false);
  assert.equal((await f.email(a,{send:true})).status,404);
  assert.equal((await f.email(a,{send:true},{cookies:otherCookies,actor:other})).status,404);
  env.NOTEBOOK_LEARN_PROFILE_CHOICE=ownPin.replace(':self-v1:',':1:');
  assert.equal((await f.email(a,{send:true})).status,404);
  env.NOTEBOOK_LEARN_PROFILE_CHOICE=ownPin;
  for (const change of ["email='profile+synthetic-owner@local.invalid'","email_verified=0"]) {
    f.sql.exec('SAVEPOINT account; UPDATE user SET '+change+" WHERE id='synthetic-owner'");
    assert.equal(await f.visible(a),false);
    assert.equal((await f.email(a,{send:true})).status,404);
    f.sql.exec('ROLLBACK TO account; RELEASE account');
  }
  assert.equal(f.mail.length,0);
  assert.equal(await f.visible(a),'verify');
});

test('changed account invalidates challenge and session, and delivery failure cannot mint proof',async t=>{
  const f=await setup(t,'admin',false);
  assert.equal((await f.email(a,{send:true})).status,200);
  const code=f.code();
  f.sql.exec("UPDATE user SET email_verified=0,updated_at=2 WHERE id='synthetic-owner'");
  assert.equal((await f.email(a,{code})).status,404);
  f.sql.exec("UPDATE user SET email_verified=1,updated_at=3 WHERE id='synthetic-owner'");
  assert.equal((await f.email(a,{code})).status,403);
  f.sql.exec('UPDATE verification SET updated_at=updated_at-61000');
  await f.authenticate(a);
  f.sql.exec("UPDATE user SET email='updated@example.test',updated_at=4 WHERE id='synthetic-owner'");
  assert.equal((await f.call(a)).status,404);
  assert.equal(await f.visible(a),'verify');
  f.sql.exec('UPDATE verification SET updated_at=updated_at-61000');
  t.mock.method(globalThis,'fetch',async()=>{throw new Error('test delivery ambiguity')});
  assert.equal((await f.email(a,{send:true})).status,503);
  assert.equal((await f.email(a,{code:f.code()})).status,403);
  assert.equal((await f.call(a)).status,404);
});

test('two eligible accounts receive only their own codes and cannot exchange challenges or sessions',async t=>{
  const f=await setup(t,'learner',false);
  assert.equal((await f.email(a,{send:true})).status,200);
  const ownChallenge=f.cookies, ownCode=f.code();
  assert.equal((await f.email(a,{code:ownCode})).status,200);
  const ownSession=f.cookies;
  const otherBook='sub_'+'d'.repeat(20);
  f.sql.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,source_scope,created_by,created_at,updated_at)
    VALUES(?,?,'Independent notebook','skill','active','supplemental',?,'t','t')`).run(otherBook,other,other);
  f.sql.prepare("INSERT INTO notebook_learn_epochs VALUES(?,?,1,lower(hex(randomblob(16))))").run(otherBook,epoch);
  env.NOTEBOOK_LEARN_PROFILE_CHOICE=['learning-hub-production',commit,other,other,'self-v1',inactive,epoch].join(':');
  const selectOther=async value=>value.replace(await f.profile(owner),await f.profile(other));
  const otherBase=await selectOther(f.base);
  const asOther=async value=>({cookies:await selectOther(value),actor:other});
  assert.equal((await f.call(otherBook,'GET',null,await asOther(ownSession))).status,404);
  assert.equal((await f.email(otherBook,{code:ownCode},await asOther(ownChallenge))).status,403);
  const sent=await f.email(otherBook,{send:true},await asOther(f.base));
  assert.equal(sent.status,200);
  assert.deepEqual(f.mail.map(message=>message.to),[owner+'@example.test',other+'@example.test']);
  const challenge=cookiePair(sent.headers.get('set-cookie'));
  assert.equal((await f.email(otherBook,{code:f.code()},{cookies:f.base+'; '+challenge})).status,404);
  const confirmed=await f.email(otherBook,{code:f.code()},{cookies:otherBase+'; '+challenge,actor:other});
  assert.equal(confirmed.status,200);
  const otherSession=otherBase+'; '+cookiePair(confirmed.headers.get('set-cookie'));
  assert.equal((await f.call(otherBook,'GET',null,{cookies:otherSession,actor:other})).status,200);
  assert.equal((await f.call(a,'GET',null,{cookies:otherSession,actor:other})).status,404);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,0);
});

test('valid Speaking permits and Profile email sessions work only for their own purpose',async t=>{
  const f=await setup(t,'learner',false);
  const speaking={profile:owner,account:owner,subject:a,project:'proj_SyntheticFixture01'};
  f.sql.prepare(`INSERT INTO speaking_owner_enrollments(learner_id,account_id,subject_id,project_id,enrolled_at,updated_at)
    VALUES(?,?,?,?,1,1)`).run(owner,owner,a,speaking.project);
  const permit=cookiePair(await issueOwnerStepUp(env.DB,secret,speaking,true,enrollmentGuard(speaking,1)));
  assert.ok(await ownerPermitHash(env.DB,f.base+'; '+permit,secret,speaking,owner));
  assert.equal((await f.call(a,'GET',null,{cookies:f.base+'; '+permit})).status,404);
  assert.equal(f.mail.length,0);
  await f.authenticate(a);
  assert.equal((await f.call(a)).status,200);
  assert.equal(await ownerPermitHash(env.DB,f.cookies,secret,speaking,owner),null);
});


test('a current same-account device reuses verification without sending email or enabling a notebook',async t=>{
  const f=await setup(t,'admin',false);
  const identity=await changeDeclarationContext(f.db,f.base,secret,owner,true);
  const base=f.base+'; '+cookiePair(identity);
  const req=(cookie=base)=>new Request(origin,{headers:{cookie}});
  const house=await householdSessionKey(req(),env);
  const current=await selectionDigest(base,secret);
  f.sql.prepare('INSERT INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at) VALUES(?,?,1,?)').run(owner,owner,Date.now());
  const issue=async (account,householdHash,selection)=>cookiePair(await issueProfileDevice(f.db,secret,{
    learner:owner,account,project:'proj_SyntheticFixture01',generation:1,householdHash,selection,guard:{sql:'1',params:[]},
  },true,true));
  const good=base+'; '+await issue(owner,await sha256Hex(house),current);
  const differentHouse=base+'; '+await issue(owner,'0'.repeat(64),current);
  const borrowed=base+'; '+await issue(other,await sha256Hex(house),current);
  for (const cookies of [f.base,base,differentHouse,borrowed])
    assert.equal((await f.call(a,'GET',null,{cookies})).status,404);
  assert.equal((await f.call(third,'GET',null,{cookies:good})).status,409);
  assert.equal((await f.email(a,{send:true},{cookies:good})).status,409);
  const profile=await (await f.call(a,'GET',null,{cookies:good})).json();
  assert.equal(profile.choosing,true);
  assert.equal(profile.optedIn,false);
  assert.equal(f.mail.length,0);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,0);
  const guard=await sameAccountPersonalGuard(f.db,env,req(good),owner);
  assert.ok(guard);
  assert.equal((await f.call(a,'PATCH',{...profile,optedIn:true},{cookies:good})).status,200);

  await changeDeclarationContext(f.db,good,secret,other,true);
  assert.equal(await f.db.prepare('SELECT 1 WHERE '+guard.sql).bind(...guard.params).first(),null);
  assert.equal((await f.call(a,'GET',null,{cookies:good})).status,404);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM notebook_learn_profiles').get().n,1);
  assert.equal(f.mail.length,0);
});
