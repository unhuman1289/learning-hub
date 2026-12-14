import { test } from 'node:test';
import assert from 'node:assert/strict';
import { profileNoticeHash, shortAudioNoticeHash } from '../lib/speaking/profile-notice.ts';
import { saveSpeakingResult } from '../lib/speaking/results.ts';
import { audioPacket } from '../lib/speaking/audio-packet.ts';
import { wavBytes } from '../lib/speaking/audio-clip.ts';
import { callScopeAllowed, readCall } from '../lib/speaking/store.ts';
import { SpeakingCallRoom } from '../build/speaking-call.ts';
import { liveProvider } from '../lib/speaking/live.ts';
import { runtime, setup, enable, learner, linked, german, chinese, french, email, germanAssignment, chineseAssignment, providerResponse, note, overlap } from './speaking-profile-fixture.mjs';

test('an expired undispatched reservation keeps the ordinary end path',async t=>{
  const {db,browser,rooms}=await setup(t,{legacy:true});
  const a=await browser();
  await enable(a,await a.state());
  const {id}=await (await a.start()).json();
  const deadline=Date.now()-1;
  db.sqlite.prepare('UPDATE speaking_calls SET started_at=?,deadline_at=?,profile_session_until=? WHERE id=?')
    .run(deadline-300_000,deadline,deadline,id);
  assert.deepEqual(await (await a.pending()).json(),{pending:true,uncertain:false,canClose:true});
  assert.equal((await a.pending({action:'end'})).status,200);
  assert.equal(rooms.at(-1).action,'end');
});

for (const outcome of ['confirmed','existing sideband wins','D1 write retry','zero-row acknowledgement',
  'ambiguous committed acknowledgement','wrong acknowledgement','missing handle','extra cleanup handle',
  'extra pending usage','proven closed secondary handle','missing key','rotated key','abandoned','abandoned during close',
  'released without acknowledgement','ordinary closed row','claim unconfirmed']) {
  test(`pending route retries an expired call with current profile proof: ${outcome}`,async t=>{
    const {db,browser,rooms}=await setup(t,{legacy:true});
    const a=await browser();
    await enable(a,await a.state());
    const {id}=await (await a.start()).json();
    const call=await readCall(db,linked,id);
    // The usual pending route still checks the current call with its original permit.
    await a.pending();
    assert.equal(rooms.at(-1).action,'status');
    assert.equal(rooms.at(-1).ownerPermit,call.owner_permit_hash);
    const deadline=Date.now()-1;
    db.sqlite.prepare(`UPDATE speaking_calls SET started_at=?,deadline_at=?,status='uncertain',
      transport_trace_id='synthetic-recovery-trace',evidence='{"proof":{"observed":true},"delivery":null}' WHERE id=?`).run(deadline-300_000,deadline,id);
    const recovered=await browser();
    const other=await browser({profile:learner});
    db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id,verified_at) VALUES(?,?,1)').run(learner,learner);
    if (outcome==='abandoned') db.sqlite.prepare('UPDATE speaking_calls SET abandoned_at=? WHERE id=?').run(deadline,id);
    if (outcome==='missing key') delete runtime.env.OPENAI_API_KEY;
    if (outcome==='rotated key') runtime.env.OPENAI_API_KEY='rotated-fixture-key';
    const original=await readCall(db,linked,id);
    const repair=['D1 write retry','zero-row acknowledgement'].includes(outcome);
    const closes=repair || ['confirmed','existing sideband wins','proven closed secondary handle','ambiguous committed acknowledgement'].includes(outcome);
    const releasedDuringClose=['abandoned during close','released without acknowledgement'].includes(outcome);
    const attempts=closes || outcome==='wrong acknowledgement' || releasedDuringClose;
    if (outcome==='ordinary closed row') db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
    const history=()=>db.sqlite.prepare('SELECT * FROM speaking_history').all();
    const previousHistory=history();
    const providerId=outcome==='missing handle' ? null : 'live_fixture';
    let durable={owner:linked,id,cleanup:providerId ? [providerId] : [],tries:6,pendingUsage:{},syncPending:false,
      proof:{observed:true},finalUsage:{},
      control:{phase:'uncertain',deadlineAt:deadline,providerId,generation:1,startedAt:call.started_at}};
    if (outcome==='extra cleanup handle') durable.cleanup.push('live_secondary');
    if (['extra pending usage','proven closed secondary handle'].includes(outcome))
      durable.pendingUsage.live_secondary={generation:2,until:deadline};
    if (outcome==='proven closed secondary handle') durable.confirmedClosed=['live_secondary'];
    let queue=Promise.resolve();
    let alarm;
    const waits=[];
    const state={
      waitUntil:work=>waits.push(work),
      storage:{get:async()=>structuredClone(durable),put:async(_key,value)=>{durable=structuredClone(value);},
        setAlarm:async at=>{alarm=at;},deleteAlarm:async()=>{alarm=undefined;}},
      blockConcurrencyWhile(callback){const step=queue.then(callback);queue=step.catch(()=>{});return step;},
    };
    const commands=[];
    let sendClose;
    let closeSent;
    const sent=new Promise(resolve=>{closeSent=resolve;});
    class Socket extends EventTarget {
      send(data){
        commands.push(JSON.parse(data));
        sendClose=()=>{
          const acknowledged=closes || outcome==='abandoned during close' ? providerId : 'live_wrong';
          this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'session.closed',session:{id:acknowledged}})}));
          this.close();
        };
        closeSent();
      }
      close(){this.dispatchEvent(new Event('close'));}
    }
    let attached=0;
    const fakeProvider=key=>liveProvider(key,async(url,options)=>{
      assert.match(String(url),/\/live\/sessions\/live_fixture\/attach$/);
      assert.equal(options.headers.Authorization,'Bearer fake-provider-key');
      assert.equal((await readCall(db,linked,id)).close_only,1);
      assert.equal(durable.expiredClose,'attempted');
      attached++;
      return {status:101,webSocket:new Socket()};
    });
    const oldSocket=new Socket();
    const oldRoom=new SpeakingCallRoom(state,runtime.env,()=>({attach:async()=>oldSocket,hangup:async()=>false}));
    if (outcome==='existing sideband wins') {
      durable.tries=5;
      durable.control.phase='closing';
      durable.pendingUsage[providerId]={generation:1,until:deadline};
      await oldRoom.alarm();
      assert.equal(durable.tries,6);
      assert.equal(oldRoom.socketById.get(providerId),oldSocket);
    }
    const binding={idFromName:name=>name,get:()=>({fetch:(url,init)=>{
      // Reconstruct from durable state on each request, including replay.
      const room=new SpeakingCallRoom(state,runtime.env,fakeProvider);
      return room.fetch(new Request(url,init));
    }})};
    runtime.env.SPEAKING_ROOM=binding;
    const retry={action:'retry-close',callId:id};
    const before=await (await recovered.pending()).json();
    assert.equal(attached,0);
    assert.equal((await other.pending(retry)).status,404);
    assert.equal((await recovered.pending(retry,'https://foreign.example.test')).status,403);
    assert.equal(attached,0);
    if (['abandoned','ordinary closed row'].includes(outcome)) {
      assert.equal(before.pending,false);
      const released=await (await recovered.pending(retry)).json();
      assert.equal(released.pending,false);
      assert.equal(released.closureConfirmed,undefined);
      assert.equal(released.today.used,1);
    } else if (attempts) {
      assert.equal(before.retryCallId,id);
      const retrying=recovered.pending(retry);
      await Promise.race([sent,retrying.then(()=>assert.fail('The close request did not reach the provider fixture'))]);
      assert.equal((await readCall(db,linked,id)).status,'uncertain');
      assert.equal((await a.command(id,{action:'captions',generation:1})).status,410);
      assert.equal((await (await recovered.pending(retry)).json()).pending,true);
      assert.equal(attached,1);
      if (repair) db.sqlite.exec(`CREATE TRIGGER reject_close BEFORE UPDATE OF status ON speaking_calls
        BEGIN SELECT ${outcome==='zero-row acknowledgement' ? 'RAISE(IGNORE)' : "RAISE(ABORT,'synthetic write failure')"}; END`);
      if (outcome==='ambiguous committed acknowledgement') {
        const prepare=db.prepare.bind(db);
        t.mock.method(db,'prepare',sql=>{
          const statement=prepare(sql);
          if (sql.includes("SET status='closed'")) {
            const run=statement.run;
            statement.run=async()=>{await run(); throw new Error('Lost acknowledgement after commit');};
          }
          return statement;
        });
      }
      if (releasedDuringClose) db.sqlite.prepare('UPDATE speaking_calls SET abandoned_at=? WHERE id=?').run(deadline,id);
      if (outcome==='existing sideband wins') {
        oldSocket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'session.closed',session:{id:providerId}})}));
        await Promise.all(waits);
        assert.equal((await readCall(db,linked,id)).status,'closed');
      }
      sendClose();
      const result=await (await retrying).json();
      assert.equal(result.pending,repair || outcome==='wrong acknowledgement');
      assert.equal(result.retryCallId,undefined);
      assert.equal(result.closureConfirmed,closes && !repair ? true : undefined);
      if (repair) {
        assert.equal((await readCall(db,linked,id)).status,'uncertain');
        assert.equal(durable.syncPending,true);
        assert.ok(alarm>Date.now());
        db.sqlite.exec('DROP TRIGGER reject_close');
        if (outcome==='zero-row acknowledgement') {
          await new SpeakingCallRoom(state,runtime.env,fakeProvider).alarm();
          assert.equal((await readCall(db,linked,id)).status,'closed');
          assert.equal(durable.syncPending,false);
        }
      }
      if (releasedDuringClose) {
        const replay=await (await recovered.pending(retry)).json();
        assert.equal(replay.pending,false);
        assert.equal(replay.closureConfirmed,undefined);
        assert.equal(replay.today.used,1);
        assert.equal(durable.expiredClose,outcome==='abandoned during close' ? 'abandoned' : 'attempted');
      } else {
        const replay=await (await recovered.pending(retry)).json();
        assert.equal(replay.pending,!closes);
        assert.equal(replay.closureConfirmed,closes ? true : undefined);
        if (closes) {
          assert.equal(replay.today.used,1);
          assert.equal(durable.syncPending,false);
          assert.equal(await callScopeAllowed(db,runtime.env,await readCall(db,linked,id),call.owner_permit_hash,Date.now()),true);
          assert.equal((await (await a.status(id)).json()).closeOnly,true);
          assert.equal((await a.command(id,{action:'captions',generation:1})).status,410);
          assert.equal((await a.command(id,{action:'result',answer:null,completeAssignment:false})).status,410);
          assert.equal((await a.end(id)).status,200);
        }
      }
      assert.equal(attached,1);
      assert.deepEqual(commands,[{type:'session.close'}]);
    } else {
      assert.equal(before.pending,true);
      assert.equal(before.retryCallId,outcome==='claim unconfirmed' ? id : undefined);
      if (outcome==='claim unconfirmed') db.sqlite.exec(`CREATE TRIGGER reject_claim BEFORE UPDATE OF close_only ON speaking_calls
        BEGIN SELECT RAISE(IGNORE); END`);
      if (['extra pending usage','missing handle'].includes(outcome)) await oldRoom.alarm();
      assert.equal((await (await recovered.pending(retry)).json()).pending,true);
      assert.equal(attached,0);
    }
    assert.deepEqual({...await readCall(db,linked,id)},{...original,status:closes || outcome==='ordinary closed row' ? 'closed' : 'uncertain',
      close_only:Number(attempts),...(releasedDuringClose && {abandoned_at:deadline})});
    assert.deepEqual(history(),previousHistory);
    assert.equal(db.sqlite.prepare('SELECT count(*) AS n FROM speaking_calls').get().n,1);
  });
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
  assert.equal((await a.start()).status,403);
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
  assert.equal((await a.start()).status,403);
  await enable(a,state);
  assert.equal(mail.length,0);
  const revoke=await a.act(await a.state(),'revoke');
  assert.equal(revoke.status,200,await revoke.text());
  assert.equal((await a.state()).verified,false);
  assert.equal(db.sqlite.prepare('SELECT enrolled_at FROM speaking_owner_enrollments').get().enrolled_at,null);
  assert.equal((await a.act(state,'consent',{hash:await profileNoticeHash()})).status,409);
});

test('the 15-second grant cannot start or upload full audio; one new consent reuses the verified profile',async t=>{
  const {db,browser,mail,requests}=await setup(t,{legacy:true});
  const a=await browser();
  await enable(a,await a.state());
  const started=await a.start();
  assert.equal(started.status,200);
  const {id}=await started.json();
  const original=await readCall(db,linked,id);
  const hash=await shortAudioNoticeHash();
  assert.notEqual(hash,await profileNoticeHash());
  db.sqlite.prepare('UPDATE speaking_profile_consents SET notice_hash=? WHERE learner_id=? AND revision=?')
    .run(hash,linked,original.profile_revision);
  db.sqlite.prepare('UPDATE speaking_calls SET profile_audio=1 WHERE id=?').run(id);
  const old=await readCall(db,linked,id);
  assert.equal(await callScopeAllowed(db,runtime.env,old,old.owner_permit_hash,Date.now()),true,
    'an existing old Live call can finish');
  const stop=await a.end(id);
  assert.equal(stop.status,200);
  assert.equal((await stop.json()).fullAudioUploadAllowed,false);
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  const large=audioPacket(crypto.randomUUID(),{callMs:300000,segments:[[0,1000,null]]},wavBytes(new Int16Array(32*16000).fill(4000)));
  const state=await a.state();
  assert.equal(state.verified,true);
  assert.equal(state.granted,false);
  assert.equal((await a.act(state,'consent',{hash})).status,409);
  assert.notEqual((await a.start()).status,200);
  assert.equal((await a.clip(id,large)).status,404);
  await enable(a,await a.state());
  assert.equal((await a.clip(id,large)).status,404,'a fresh agreement cannot upgrade an old call');
  const next=await a.start();
  assert.equal(next.status,200);
  assert.equal((await readCall(db,linked,(await next.json()).id)).profile_audio,2);
  assert.equal(mail.length,0);
  assert.equal(requests.length,0);
});

test('a different individually verified profile can use Live without receiving the full-audio grant',async t=>{
  const {db,browser,caseLearner,mail}=await setup(t);
  runtime.env.SPEAKING_OWNER_PROFILE_ID=linked;
  const a=await browser();
  const state=await a.state();
  assert.equal((await a.act(state,'send')).status,200);
  const code=/Mã mở bài Nói: (\d{6})/.exec(mail[0].text)[1];
  assert.equal((await a.act(state,'verify',{code})).status,200);
  await enable(a,await a.state());
  const response=await a.start();
  assert.equal(response.status,200);
  assert.equal((await readCall(db,caseLearner,(await response.json()).id)).profile_audio,null);
});

test('same-session closed clip is claimed once, never saved, and a late result cannot survive withdrawal',{timeout:5000},async t=>{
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


test('a remembered passphrase browser upgrades its old verified entitlement without a code or new account',async t=>{
  const {db,browser,mail,notebook}=await setup(t,{legacy:true,passphrase:true,mailboxSettings:false});
  const owner=await browser({remembered:true,choose:false});
  const other=await browser();
  const state=await owner.state();
  assert.equal(state.verified,true);
  assert.equal(state.available,true);
  assert.equal(state.granted,false);
  assert.equal((await other.start()).status,403);
  await enable(owner,state);
  assert.equal(mail.length,0);
  assert.equal((await other.start()).status,403);
  const started=await owner.start();
  assert.equal(started.status,200,await started.clone().text());
  const {id}=await started.json();
  const call=await readCall(db,linked,id);
  assert.ok(call.profile_revision);
  assert.equal(call.profile_audio,2);
  assert.equal(call.profile_proof,'device');
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  notebook(chinese,'zh-CN');
  assert.equal((await owner.start(chinese)).status,200);

  const before=db.sqlite.prepare('SELECT verified_at FROM speaking_profile_verifications WHERE learner_id=?').get(linked);
  const login=await other.state();
  assert.equal(login.verified,false);
  const sent=await other.act(login,'send');
  assert.equal(sent.status,200,await sent.text());
  const code=/Mã mở bài Nói: (\d{6})/.exec(mail[0].text)[1];
  const verified=await other.act(login,'verify',{code});
  assert.equal(verified.status,200,await verified.text());
  assert.equal((await other.state()).granted,true);
  assert.deepEqual(db.sqlite.prepare('SELECT verified_at FROM speaking_profile_verifications WHERE learner_id=?').get(linked),before);
  db.sqlite.exec("UPDATE speaking_calls SET status='closed'");
  assert.equal((await other.start(chinese)).status,200);
});

test('old-client withdrawal still works when the linked mailbox is ineligible for the upgrade',async t=>{
  const {db,browser}=await setup(t,{legacy:true,passphrase:true,mailboxSettings:'child'});
  const owner=await browser({remembered:true});
  const shared=await browser();
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_profile_verifications').get().n,0);
  assert.equal((await owner.state()).canWithdraw,true);
  assert.equal((await shared.legacy('withdraw-consent')).status,403);
  assert.equal((await owner.legacy('withdraw-consent')).status,200);
  assert.equal((await owner.legacy('resume')).status,404);
});

test('close and status from a revoked call do not tell the client to upload the clip',async t=>{
  const {db,browser}=await setup(t,{legacy:true});
  const a=await browser(), b=await browser();
  await enable(a,await a.state());
  const active=await a.start();
  assert.equal(active.status,200,await active.clone().text());
  const {id}=await active.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  assert.equal((await (await a.end(id)).json()).fullAudioUploadAllowed,true);
  assert.equal((await (await b.end(id)).json()).fullAudioUploadAllowed,false);
  const stopped=await b.act(await b.state(),'withdraw');
  assert.equal(stopped.status,200,await stopped.text());
  assert.equal((await (await a.end(id)).json()).fullAudioUploadAllowed,false);
  assert.equal((await (await a.status(id)).json()).fullAudioUploadAllowed ?? false,false);
});


test('a profile switch during call admission invalidates the pending INSERT and an old preflight', {timeout:5000}, async t=>{
  const {db,browser,rooms}=await setup(t,{legacy:true});
  const a=await browser();
  await enable(a,await a.state());
  const scope=await a.startScope(german);
  let reached,resume;
  const waiting=new Promise(resolve=>{reached=resolve;});
  const paused=new Promise(resolve=>{resume=resolve;});
  runtime.env.DB={...db,prepare(query) {
    const statement=db.prepare(query);
    if (!query.includes('INSERT OR IGNORE INTO speaking_calls')) return statement;
    const first=statement.first;
    statement.first=async()=>{reached();await paused;return first();};
    return statement;
  }};
  const pending=a.start(german,crypto.randomUUID(),null,scope);
  await waiting;
  assert.equal((await a.select(learner)).status,200);
  assert.equal((await a.select(linked)).status,200);
  resume();
  assert.equal((await pending).status,409);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
  assert.equal((await a.start(german,crypto.randomUUID(),null,scope)).status,403);
  assert.equal(rooms.length,0);
  assert.equal((await a.start()).status,200);
});


test('refreshing an Access assertion keeps the selection proof, but an expired assertion cannot upload',async t=>{
  const {db,browser,requests}=await setup(t,{legacy:true});
  const a=await browser();
  await enable(a,await a.state());
  const started=await a.start();
  assert.equal(started.status,200);
  const {id}=await started.json();
  db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
  await a.refreshAccess();
  assert.equal((await (await a.status(id)).json()).fullAudioUploadAllowed,true);
  await a.refreshAccess(Math.floor(Date.now()/1000)-10);
  const clip={requestId:crypto.randomUUID(),audio:Buffer.from(wavBytes(new Int16Array(32_000).fill(4000))).toString('base64'),
    segments:[{atMs:0,afterPartnerMs:600}]};
  assert.equal((await a.clip(id,clip)).status,404);
  assert.equal(requests.length,0);
});

for (const stage of ['before claim','after claim']) test(
  'cross-device withdrawal '+stage+' stops provider dispatch',{timeout:5000},async t=>{
    const {db,browser,requests}=await setup(t,{legacy:true});
    const a=await browser(), b=await browser();
    await enable(a,await a.state());
    const started=await a.start();
    assert.equal(started.status,200);
    const {id}=await started.json();
    db.sqlite.prepare("UPDATE speaking_calls SET status='closed' WHERE id=?").run(id);
    const clip=audioPacket(crypto.randomUUID(),{callMs:300000,segments:[[0,600,null],[120000,170000,5000]]},
      wavBytes(new Int16Array(240*16000).fill(4000)));
    let reached,resume;
    const waiting=new Promise(resolve=>{reached=resolve;});
    const paused=new Promise(resolve=>{resume=resolve;});
    runtime.env.DB={...db,prepare(query) {
      const statement=db.prepare(query);
      if (!query.includes('INSERT INTO speaking_audio_feedback')) return statement;
      const first=statement.first;
      statement.first=async()=>{
        const early=stage==='after claim' ? await first() : null;
        reached();
        await paused;
        return stage==='before claim' ? first() : early;
      };
      return statement;
    }};
    const pending=a.clip(id,clip);
    await waiting;
    assert.equal((await b.legacy('withdraw-consent')).status,200);
    resume();
    const response=await pending;
    assert.equal(response.status,stage==='before claim' ? 403 : 200);
    assert.equal(requests.length,0);
    assert.equal(db.sqlite.prepare("SELECT count(*) n FROM speaking_audio_feedback WHERE status='done'").get().n,0);
  });


test('a pending Start cannot use a later grant after disable and re-enable on another browser', {timeout:5000}, async t=>{
  const {db,browser,rooms}=await setup(t,{legacy:true,passphrase:true});
  const a=await browser({remembered:true}), b=await browser({remembered:true});
  await enable(a,await a.state());
  const oldScope=await a.startScope(german);
  assert.ok(oldScope);
  let reached,resume,intercept=true;
  const waiting=new Promise(resolve=>{reached=resolve;});
  const paused=new Promise(resolve=>{resume=resolve;});
  runtime.env.DB={...db,prepare(query) {
    const statement=db.prepare(query);
    if (!intercept || !query.includes("status='open' AND deadline_at<=?")) return statement;
    const first=statement.first;
    statement.first=async()=>{intercept=false;reached();await paused;return first();};
    return statement;
  }};
  const pending=a.start(german,crypto.randomUUID(),null,oldScope);
  await waiting;
  try {
    assert.equal((await b.act(await b.state(),'withdraw')).status,200);
    await enable(b,await b.state());
  } finally { resume(); }
  assert.equal((await pending).status,409);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
  assert.equal(rooms.length,0);
  const fresh=await a.start();
  assert.equal(fresh.status,200,await fresh.clone().text());
  const {id}=await fresh.json();
  assert.equal((await readCall(db,linked,id)).profile_revision,3);
  assert.equal(rooms.length,1);
});
