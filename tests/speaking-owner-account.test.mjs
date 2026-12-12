// Account verification survives browser sign-in, while consent and each browser's authority can end independently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OWNER_STEP_UP_MS, OWNER_COOKIE } from '../lib/speaking/owner.ts';
import { OWNER_DEVICE_COOKIE, OWNER_DEVICE_IDLE_MS } from '../lib/speaking/owner-device.ts';
import { profileNoticeHash } from '../lib/speaking/profile-notice.ts';
import { runtime, setup, enable, linked, learner } from './speaking-profile-fixture.mjs';

const mailCode=mail=>/Mã mở bài Nói: (\d{6})/.exec(mail.at(-1).text)[1];
async function signIn(browser,mail,options={}) {
  const state=await browser.state();
  const sent=await browser.act(state,'send');
  assert.equal(sent.status,200,await sent.text());
  const signed=await browser.act(state,'verify',{code:mailCode(mail),...options});
  assert.equal(signed.status,200,await signed.text());
  return signed;
}
const activeDevices=db=>db.sqlite.prepare('SELECT count(*) n FROM speaking_owner_devices WHERE revoked_at IS NULL').get().n;
const verification=db=>db.sqlite.prepare('SELECT generation,verified_at FROM speaking_profile_verifications WHERE learner_id=?').get(linked);

test('two personally authenticated browsers keep separate proofs and share the durable profile record',async t=>{
  const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const phone=await browser({remembered:true});
  const laptop=await browser();
  const before=verification(db);
  await enable(phone,await phone.state());
  await signIn(laptop,mail);
  assert.deepEqual(verification(db),before);
  assert.equal(mail.length,1);
  assert.equal((await phone.state()).granted,true);
  assert.equal((await laptop.state()).granted,true);
  assert.equal(activeDevices(db),2);
  assert.notEqual(phone.cookies.get(OWNER_DEVICE_COOKIE),laptop.cookies.get(OWNER_DEVICE_COOKIE));
});

test('global revoke from an old client ends the other browser and rejects a picker-only action',async t=>{
  const {db,browser,mail,rooms}=await setup(t,{legacy:true,passphrase:true});
  const phone=await browser({remembered:true}), laptop=await browser(), shared=await browser();
  await enable(phone,await phone.state());
  await signIn(laptop,mail);
  const started=await laptop.start();
  assert.equal(started.status,200);
  const {id}=await started.json();
  assert.equal((await shared.legacy('sign-out-everywhere')).status,403);
  assert.equal((await phone.legacy('sign-out-everywhere')).status,200);
  assert.equal(verification(db).verified_at,null);
  assert.equal(activeDevices(db),0);
  assert.equal(db.sqlite.prepare('SELECT enrolled_at FROM speaking_owner_enrollments').get().enrolled_at,null);
  assert.deepEqual(rooms.filter(event=>event.action==='end').map(event=>event.id),[id]);
  assert.equal((await laptop.start()).status,503);
  assert.equal((await laptop.state()).verified,false);
});

test('a code sent before global revoke or a guardian change cannot open a personal session',async t=>{
  const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const phone=await browser({remembered:true}), laptop=await browser();
  const state=await laptop.state();
  assert.equal((await laptop.act(state,'send')).status,200);
  const first=mailCode(mail);
  assert.equal((await phone.legacy('sign-out-everywhere')).status,200);
  assert.equal((await laptop.act(state,'verify',{code:first})).status,409);
  assert.equal((await laptop.act(await laptop.state(),'verify',{code:first})).status,403);
  db.sqlite.exec("UPDATE speaking_owner_codes SET sent_at=0");
  assert.equal((await laptop.act(await laptop.state(),'send')).status,200);
  const second=mailCode(mail);
  db.sqlite.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,'t')").run(learner,linked,learner);
  db.sqlite.exec('DELETE FROM guardians');
  assert.equal((await laptop.act(await laptop.state(),'verify',{code:second})).status,403);
  assert.equal(verification(db).verified_at,null);
  assert.equal(activeDevices(db),0);
});

test('switch during browser sign-in after the code is consumed leaves no usable device', {timeout:5000}, async t=>{
  const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const laptop=await browser();
  const state=await laptop.state();
  assert.equal((await laptop.act(state,'send')).status,200);
  let reached,resume;
  const waiting=new Promise(resolve=>{reached=resolve;});
  const paused=new Promise(resolve=>{resume=resolve;});
  runtime.env.DB={...db,prepare(query) {
    const statement=db.prepare(query);
    if (!query.includes('INSERT INTO speaking_owner_devices')) return statement;
    const first=statement.first;
    statement.first=async()=>{reached();await paused;return first();};
    return statement;
  }};
  const pending=laptop.act(state,'verify',{code:mailCode(mail)});
  await waiting;
  await laptop.select(learner);
  await laptop.select(linked);
  resume();
  assert.equal((await pending).status,409);
  assert.equal(activeDevices(db),0);
  assert.equal((await laptop.state()).verified,false);
});

test('a changed notice requires new consent and a stale tab cannot overwrite the revision',async t=>{
  const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const phone=await browser({remembered:true});
  await enable(phone,await phone.state());
  const stale=await phone.state();
  db.sqlite.prepare("UPDATE speaking_profile_consents SET notice_hash=?").run('0'.repeat(64));
  assert.equal((await phone.state()).granted,false);
  const hash=await profileNoticeHash();
  assert.equal((await phone.act(stale,'consent',{hash:'0'.repeat(64)})).status,409);
  await enable(phone,await phone.state());
  assert.equal((await phone.act(stale,'consent',{hash})).status,409);
  assert.equal(mail.length,0);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM speaking_profile_consents").get().n,2);
});


function pauseAfterWrite(db,pattern) {
  let committed,resume;
  const waiting=new Promise(resolve=>{committed=resolve;});
  const pause=new Promise(resolve=>{resume=resolve;});
  runtime.env.DB={...db,prepare(query) {
    const statement=db.prepare(query);
    if (!pattern.test(query)) return statement;
    const first=statement.first;
    statement.first=async()=>{
      const saved=await first();
      committed(saved);
      await pause;
      return saved;
    };
    return statement;
  }};
  return {waiting,resume};
}

const transitions={
  'profile switch':async browser=>browser.select(learner),
  'leaving the profile':async browser=>browser.leave(),
  'local sign-out':async browser=>browser.lock(),
  'entering management mode':async browser=>browser.manage(),
};
for (const [label,transition] of Object.entries(transitions)) {
  for (const kind of ['OTP login','legacy renewal']) test(
    `a late ${kind} response cannot restore Speaking after ${label}`,{timeout:5000},async t=>{
      const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
      const other=await browser({remembered:true});
      const legacy=kind==='legacy renewal';
      const here=await browser({remembered:legacy,choose:!legacy});
      const before=verification(db);
      const state=await here.state();
      if (!legacy) assert.equal((await here.act(state,'send')).status,200);
      const {waiting,resume}=pauseAfterWrite(db,legacy ? /INSERT INTO speaking_owner_permits/ : /INSERT INTO speaking_owner_devices/);
      const pending=legacy ? here.legacy('resume') : here.act(state,'verify',{code:mailCode(mail),remember:true});
      try {
        assert.ok(await waiting,'the authorization write completed before the browser got its response');
        assert.equal((await transition(here)).status,200);
        assert.equal((await here.select(linked)).status,200);
      } finally { resume(); }
      const late=await pending;
      assert.equal(late.status,200,await late.text());
      const cookie=legacy ? OWNER_COOKIE : OWNER_DEVICE_COOKIE;
      assert.ok(here.cookies.get(cookie),'the browser really did receive the late cookie');
      assert.equal((await here.state()).verified,false);
      assert.equal((await here.start()).status,403);
      assert.equal(activeDevices(db),1,'the other browser remains the only active device');
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_owner_permits').get().n,0);
      assert.equal((await other.state()).verified,true);
      assert.deepEqual(verification(db),before);
    });
}

test('temporary proof is the default, remembering is opt-in, and local sign-out preserves profile consent',async t=>{
  const {db,browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const old=await browser({remembered:true}), temporary=await browser();
  const before=verification(db);
  await enable(old,await old.state());
  assert.equal((await temporary.state()).canRemember,true);
  const signed=await signIn(temporary,mail);
  assert.ok(signed.headers.getSetCookie().some(line=>line.startsWith(OWNER_DEVICE_COOKIE+'=') &&
    line.includes('HttpOnly; SameSite=Strict; Max-Age=900; Secure')));
  const lifetime=()=>db.sqlite.prepare(`SELECT expires_at-created_at AS ms FROM speaking_owner_devices
    WHERE profile_generation IS NOT NULL ORDER BY rowid DESC LIMIT 1`).get().ms;
  assert.equal(lifetime(),OWNER_STEP_UP_MS);
  assert.equal((await temporary.state()).canLock,true);
  assert.equal((await temporary.state()).canRemember,false);
  const room=await temporary.start();
  assert.equal(room.status,200,await room.clone().text());
  const {id}=await room.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  assert.equal((await temporary.lock()).status,200);
  assert.equal(temporary.cookies.get(OWNER_DEVICE_COOKIE),'');
  assert.equal((await old.state()).granted,true);
  assert.deepEqual(verification(db),before);

  db.sqlite.exec('UPDATE speaking_owner_codes SET sent_at=0');
  const privateBrowser=await browser();
  const remembered=await signIn(privateBrowser,mail,{remember:true});
  assert.ok(remembered.headers.getSetCookie().some(line=>line.startsWith(OWNER_DEVICE_COOKIE+'=') &&
    line.includes('Max-Age=15552000; Secure')));
  assert.equal(lifetime(),OWNER_DEVICE_IDLE_MS);
  assert.equal((await privateBrowser.state()).granted,true);
  assert.deepEqual(verification(db),before);
});

test('the short session expires server-side even if a browser still presents the cookie',async t=>{
  const {browser,mail}=await setup(t,{legacy:true,passphrase:true});
  const old=await browser({remembered:true}), temporary=await browser();
  await enable(old,await old.state());
  await signIn(temporary,mail,{remember:false});
  assert.equal((await temporary.state()).granted,true);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+OWNER_STEP_UP_MS+1});
  assert.ok(temporary.cookies.get(OWNER_DEVICE_COOKIE));
  assert.equal((await temporary.state()).verified,false);
  assert.equal((await temporary.start()).status,403);
  assert.equal((await old.state()).granted,true);
});
