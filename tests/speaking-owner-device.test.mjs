// Both the legacy trusted-device limits and current per-browser revocation use only synthetic identities.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { ownerPilot } from '../lib/speaking/owner.ts';
import { HOUSE_COOKIE } from '../lib/household.ts';
import { OWNER_DEVICE_COOKIE, OWNER_DEVICE_IDLE_MS, rememberOwnerDevice, ownerDeviceUntil,
  touchOwnerDevice, ownerGeneration, enrollOwner } from '../lib/speaking/owner-device.ts';
import { setup as profileSetup, enable, linked, learner } from './speaking-profile-fixture.mjs';

const owner='usr_owner_synthetic', other='prf_0123456789abcdef0123';
const ownerAddress='owner@example.test';
const secret='s'.repeat(40);
const env={HOUSEHOLD_GATE:'passphrase',OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture-key',
  PROFILE_COOKIE_SECRET:secret,SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_PROFILE_ID:owner,
  SPEAKING_OWNER_ACCOUNT_ID:owner,SPEAKING_OWNER_SUBJECT_ID:'sub_aaaaaaaaaaaaaaaaaaaa',
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2'};

function setup(t) {
  const db=memoryDb({through:'0055'});
  t.after(()=>db.sqlite.close());
  const users=db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,role,status,updated_at) VALUES(?,?,?,1,'admin','active',1)");
  users.run(owner,'Fixture owner',ownerAddress);
  users.run(other,'Fixture guardian','guardian@example.test');
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(owner);
  return db;
}

async function enrolled(db,pilot,at) {
  const generation=await ownerGeneration(db,pilot,at);
  assert.equal(await enrollOwner(db,pilot,generation,at),true);
  return generation;
}
const deviceRows=db=>db.sqlite.prepare('SELECT * FROM speaking_owner_devices').all();
function quietLogs(t) { for (const name of ['log','warn','error','info']) t.mock.method(console,name,()=>{}); }

test('a legacy remembered browser can still resume only its limited pilot call path',async t=>{
  const {browser,mail}=await profileSetup(t,{legacy:true,passphrase:true});
  const owner=await browser({remembered:true,choose:false});
  assert.equal((await owner.legacy('resume')).status,200);
  assert.equal((await owner.start()).status,200);
  assert.equal(mail.length,0);
  assert.equal((await (await browser()).legacy('resume')).status,403);
});

test('a current device proof is specific to its household session and selected profile',async t=>{
  const {browser,mail}=await profileSetup(t,{legacy:true,passphrase:true});
  const old=await browser({remembered:true});
  await enable(old,await old.state());
  const a=await browser(), b=await browser();
  const state=await a.state();
  assert.equal((await a.act(state,'send')).status,200);
  const code=/Mã mở bài Nói: (\d{6})/.exec(mail[0].text)[1];
  assert.equal((await a.act(state,'verify',{code})).status,200);
  const device=a.cookies.get(OWNER_DEVICE_COOKIE);
  b.cookies.set(OWNER_DEVICE_COOKIE,device);
  assert.equal((await b.state()).verified,false);
  b.cookies.set(HOUSE_COOKIE,a.cookies.get(HOUSE_COOKIE));
  await b.select(learner);
  b.cookies.set(OWNER_DEVICE_COOKIE,device);
  assert.equal((await b.state()).verified,undefined);
});

test('local lock and reselection end an old personal proof while the durable grant survives',async t=>{
  const {browser,db}=await profileSetup(t,{legacy:true,passphrase:true});
  const a=await browser({remembered:true}), b=await browser({remembered:true});
  await enable(a,await a.state());
  const original=a.cookies.get(OWNER_DEVICE_COOKIE);
  assert.equal((await a.lock()).status,200);
  assert.equal((await a.select(linked)).status,200);
  a.cookies.set(OWNER_DEVICE_COOKIE,original);
  assert.equal((await a.state()).verified,false);
  assert.equal((await b.state()).granted,true);
  assert.ok(deviceRows(db).some(row=>row.revoked_at!=null));
  assert.equal((await b.leave()).status,200);
  assert.ok(deviceRows(db).every(row=>row.revoked_at!=null));
  assert.ok(db.sqlite.prepare("SELECT 1 FROM speaking_profile_consents WHERE action='grant'").get());
});

test('no fixed re-verification: a sign-in renews on use with no total cap, ends after 180 idle days, and on e-mail, role or guardian changes',async t=>{
  const db=setup(t);
  quietLogs(t);
  const pilot=ownerPilot(env);
  const at=Date.now();
  const day=86_400_000;
  const signIn=async(now=at)=>{
    const line=await rememberOwnerDevice(db,secret,pilot,null,true,await enrolled(db,pilot,now),now);
    return OWNER_DEVICE_COOKIE+'='+line.split(';')[0].split('=')[1];
  };
  const kept=await signIn();
  // Used every 150 days, it stays open past 30 days, past 400 days and on: no total cap.
  for (const used of [150,300,450,600,750]) {
    assert.ok(await touchOwnerDevice(db,secret,pilot,kept,at+used*day),'day '+used);
    assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,kept,at+used*day),at+used*day+OWNER_DEVICE_IDLE_MS);
  }
  assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,kept,at+750*day+OWNER_DEVICE_IDLE_MS),null,'180 days after the last use');
  const idle=await signIn();
  assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,idle,at+OWNER_DEVICE_IDLE_MS-1));
  assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,idle,at+OWNER_DEVICE_IDLE_MS),null,'180 days without use');

  const changes=[
    ["UPDATE user SET email='owner-new@example.test' WHERE id=?",owner],
    ["UPDATE user SET role='learner' WHERE id=?",owner],
    ["UPDATE learner_settings SET role='child' WHERE user_id=?",owner],
    ["INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('"+other+"',?,'"+other+"','t')",owner],
  ];
  for (const [sql,id] of changes) {
    const device=await signIn();
    assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1));
    db.sqlite.prepare(sql).run(id);
    assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1),null,sql);
    assert.equal(db.sqlite.prepare('SELECT enrolled_at FROM speaking_owner_enrollments WHERE learner_id=?').get(owner).enrolled_at,null,sql);
  }
  // Changing back does not bring a sign-in back.
  db.sqlite.prepare("UPDATE user SET email=?,role='admin' WHERE id=?").run(ownerAddress,owner);
  db.sqlite.prepare("UPDATE learner_settings SET role='adult' WHERE user_id=?").run(owner);
  db.sqlite.prepare('DELETE FROM guardians').run();
  assert.equal(deviceRows(db).filter(row=>row.revoked_at===null && row.expires_at>at+1).length,0);
  // An unrelated profile's change touches nothing.
  const device=await signIn();
  db.sqlite.prepare("UPDATE user SET email='someone@example.test' WHERE id=?").run(other);
  assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+1));
});

test('no browser count: every open sign-in stays; only ended or expired rows are cleaned up',async t=>{
  const db=setup(t);
  const pilot=ownerPilot(env);
  const at=Date.now();
  const generation=await enrolled(db,pilot,at);
  const signIn=async now=>OWNER_DEVICE_COOKIE+'='+(await rememberOwnerDevice(db,secret,pilot,null,true,generation,now)).split(';')[0].split('=')[1];
  const devices=[];
  for (let i=0;i<6;i++) devices.push(await signIn(at+i));
  for (const device of devices) assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,at+10),'six browsers all stay signed in');
  // One ended by hand, one left unused past its idle expiry while another keeps being used.
  db.sqlite.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE rowid=(SELECT min(rowid) FROM speaking_owner_devices)').run(at+20);
  const later=at+OWNER_DEVICE_IDLE_MS+100;
  for (const device of devices.slice(2)) assert.ok(await touchOwnerDevice(db,secret,pilot,device,at+OWNER_DEVICE_IDLE_MS-1));
  assert.equal(deviceRows(db).length,6);
  const fresh=await signIn(later);
  assert.equal(deviceRows(db).length,5,'the ended and the expired row are deleted');
  for (const device of [...devices.slice(2),fresh]) assert.ok(await ownerDeviceUntil(db,secret,pilot,owner,device,later+1),'active browsers are kept');
  for (const device of devices.slice(0,2)) assert.equal(await ownerDeviceUntil(db,secret,pilot,owner,device,later+1),null);
});
