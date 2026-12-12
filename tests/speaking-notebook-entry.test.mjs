// The routine Speak exercise in the notebook's own "Bài học" list, through the real notebook route.
// Synthetic identities only; no provider, network or call is involved.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {hashPassword} from 'better-auth/crypto';
import {grantConsentRow} from './speaking-owner-consent-fixture.mjs';
import {memoryDb} from './d1-adapter.mjs';
import {MANAGE_COOKIE,signValue} from '../lib/household.ts';
import {practiceTopic} from '../lib/speaking/contracts.ts';

const runtime = globalThis.speakingNotebookFixture = {env:{},headers:new Headers()};
const hooks = registerHooks({
  resolve(specifier,context,next) {
    if (specifier==='cloudflare:workers') return next('data:text/javascript,export const env=globalThis.speakingNotebookFixture.env',context);
    if (specifier==='next/headers') return next('data:text/javascript,export const headers=()=>globalThis.speakingNotebookFixture.headers',context);
    try {return next(specifier,context);}
    catch (error) {
      if (error.code==='ERR_MODULE_NOT_FOUND' && /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier))
        return next(specifier+'.ts',context);
      throw error;
    }
  },
});
const notebook = await import('../app/api/subjects/[id]/route.ts');
const briefing = await import('../app/api/speaking/[id]/route.ts');
hooks.deregister();

const owner='usr_owner_synthetic';
const other='prf_0123456789abcdef0123';
const ownerBook='sub_aaaaaaaaaaaaaaaaaaaa';
const otherBook='sub_bbbbbbbbbbbbbbbbbbbb';
const ownerTask='la_aaaaaaaaaaaaaaaaaaaa';
const otherTask='la_bbbbbbbbbbbbbbbbbbbb';
const secret='s'.repeat(40);
const pilotEnv={
  APP_ENV:'local',ENVIRONMENT:'local',
  HOUSEHOLD_GATE:'passphrase',HOUSEHOLD_LEGACY_PROFILE_IDS:owner,PROFILE_COOKIE_SECRET:secret,
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-shared-fixture',SPEAKING_ENABLED:'false',
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:ownerBook,
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
  SPEAKING_ROOM:{},
};

async function setup(t,env=pilotEnv) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const user=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,?,?,'active',1)");
  user.run(owner,'Synthetic owner','owner@example.test',1,'admin');
  user.run(other,'Synthetic adult','profile+'+other+'@local.invalid',0,'learner');
  const settings=db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')");
  settings.run(owner);settings.run(other);
  db.sqlite.prepare("INSERT INTO account(id,account_id,provider_id,user_id,password,updated_at) VALUES('acc_owner',?,'credential',?,?,1)")
    .run(owner,owner,await hashPassword('synthetic owner passphrase'));
  const subject=db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Deutsch','skill','active','language','de-DE',?,'t','t')`);
  subject.run(ownerBook,owner,owner);subject.run(otherBook,other,other);
  const now=new Date().toISOString();
  const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Berlin'}).format(new Date());
  const job=db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded',?,?,?,'2099')`);
  const task=db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak',?,?,5,?)`);
  for (const [id,learner,book] of [[ownerTask,owner,ownerBook],[otherTask,other,otherBook]]) {
    job.run('job-'+id,learner,book,day,'job-'+id,now,now);
    task.run(id,learner,book,day,'job-'+id,JSON.stringify(practiceTopic('de-DE')),now);
  }
  Object.assign(runtime.env,{DB:db},env);
  await grantConsentRow(db,{profile:owner,account:owner,subject:ownerBook,project:pilotEnv.SPEAKING_OWNER_OPENAI_PROJECT});
  return db;
}

async function as(id,manage=false) {
  const cookies=['lh_profile='+await signValue(secret,id)];
  if (manage) cookies.push(MANAGE_COOKIE+'='+await signValue(secret,String(Math.floor(Date.now()/1000)+3600)));
  runtime.headers=new Headers({cookie:cookies.join('; ')});
}
async function book(id,learner) {
  const response=await notebook.GET(new Request('http://localhost/api/subjects/'+id+'?view=book'+(learner ? '&learner='+learner : ''),
    {headers:runtime.headers}),{params:Promise.resolve({id})});
  assert.equal(response.status,200);
  return {text:await response.clone().text(),body:await response.json()};
}
const speakRow=body=>body.today.find(item=>item.speakingId);

test('the scoped owner sees the routine Speak exercise as an open row in the notebook list',async t=>{
  await setup(t);
  await as(owner);
  const {body,text}=await book(ownerBook);
  const row=speakRow(body);
  assert.equal(row.speakingId,ownerTask);
  assert.equal(row.speakingSuspended,undefined);
  assert.equal(row.reason,'Tình huống luyện nói');
  assert.equal(body.book.speakingAvailable,true);
  // Nothing about the pilot's configuration reaches the browser.
  for (const value of ['proj_SyntheticFixture01','synthetic-shared-fixture','acc_owner','SPEAKING_OWNER']) assert.ok(!text.includes(value),value);
  // The same row opens in-app; until Settings is done (consent and this browser's sign-in) the briefing sends the
  // person there instead of offering Start, so nothing reaches the microphone.
  const opened=await briefing.GET(new Request('http://localhost/api/speaking/'+ownerTask,{headers:runtime.headers}),{params:Promise.resolve({id:ownerTask})});
  const brief=await opened.json();
  assert.equal(brief.callAvailable,false);
  assert.deepEqual(brief.callBlocked,{reason:'setup'});
  assert.deepEqual(brief.owner,{steppedUp:false,signedIn:false,ready:false,audioFeedback:false});
  assert.ok(brief.scenario.hints.length>0,'tips for the task');
  assert.equal(brief.scenario.criteria,undefined,'what is graded stays on the server');
});

test('every other profile, viewer and unconfigured deployment keeps the suspended row',async t=>{
  await setup(t);
  await as(other);
  const denied=(await book(otherBook)).body;
  assert.equal(speakRow(denied).speakingSuspended,true);
  assert.equal(speakRow(denied).reason,'Cuộc gọi đang tạm tắt');
  assert.equal(denied.book.speakingAvailable,false);
  const deniedBrief=await (await briefing.GET(new Request('http://localhost/api/speaking/'+otherTask,{headers:runtime.headers}),
    {params:Promise.resolve({id:otherTask})})).json();
  assert.equal(deniedBrief.callAvailable,false);
  assert.equal(deniedBrief.owner,undefined);

  // Management mode reading the owner's notebook sees only the household answer, not the private pilot.
  await as(other,true);
  const viewed=(await book(ownerBook,owner)).body;
  assert.equal(speakRow(viewed).speakingSuspended,true);
  assert.equal(viewed.book.speakingAvailable,false);

  for (const off of [{SPEAKING_OWNER_PILOT:'false'},{SPEAKING_OWNER_PROFILE_ID:other},{OPENAI_ENABLED:'false'},{SPEAKING_ROOM:undefined}]) {
    Object.assign(runtime.env,pilotEnv,off);
    await as(owner);
    const body=(await book(ownerBook)).body;
    assert.equal(speakRow(body).speakingSuspended,true,JSON.stringify(off));
    assert.equal(body.book.speakingAvailable,false,JSON.stringify(off));
  }
});

test('the owner row closes again when the profile stops being an eligible adult',async t=>{
  const db=await setup(t);
  await as(owner);
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(owner);
  assert.equal(speakRow((await book(ownerBook)).body).speakingSuspended,true);
});
