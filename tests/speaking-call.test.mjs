import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {callControl, newCallControl} from '../lib/speaking/control.ts';
import {memoryDb} from './d1-adapter.mjs';
import {readLanguageLanes} from '../lib/ai-jobs/language-eligibility.ts';
import {readOpenSpeakingAssignments,readSpeakingAssignment} from '../lib/lesson-v2/language-assignments.ts';
import {readAssignmentSummaries} from '../lib/lesson-v2/assignment-summary.ts';
import {admitSpeakingCall as admit,findPendingSpeakingCall,finishSpeakingControl,latestSpeakingCall,readCall,recordSpeakingTransportTrace,updateClosedEvidence} from '../lib/speaking/store.ts';
import {discussionTopic,issueSpeakingScenario,practiceTopic,startSpeakingInput} from '../lib/speaking/contracts.ts';
import {captionFragments,classifyDiscussionEvidence,classifySpeakingEvidence,emptySpeakingEvidence,markSpeakingEvidence,readCaption} from '../lib/speaking/evidence.ts';
import { LiveCreateError, liveProvider } from '../lib/speaking/live.ts';
import {completeFromSpeakingResult,readKeptEvidence,readSpeakingResult,saveSpeakingResult} from '../lib/speaking/results.ts';
import {SpeakingCallRoom} from '../build/speaking-call.ts';
import {profileNoticeHash} from '../lib/speaking/profile-notice.ts';
import {createBackup} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';
import {speakingInteractionItem} from './fixtures/speaking-interaction.mjs';

const startAt=Date.parse('2026-03-29T08:00:00Z');
const learner='synthetic';
const subject='sub_aaaaaaaaaaaaaaaaaaaa';
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const fakeEnv={HOUSEHOLD_GATE:'access',PROFILE_COOKIE_SECRET:'s'.repeat(40),SPEAKING_ROOM:{},SPEAKING_OWNER_PILOT:'true',
  SPEAKING_OWNER_OPENAI_PROJECT:'proj_SyntheticFixture01',SPEAKING_OWNER_RETENTION:'openai-standard-30d',
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',SPEAKING_OWNER_PER_DAY:'2'};
const noticeHash=await profileNoticeHash();
const session=id=>createHash('sha256').update(id).digest('hex');
function verifiedProfile(db,id) {
  db.sqlite.prepare('UPDATE user SET email_verified=1 WHERE id=?').run(id);
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id,verified_at) VALUES(?,?,1)').run(id,id);
  db.sqlite.prepare(`INSERT INTO speaking_profile_consents
    (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at) VALUES(?,1,?,1,?,?,'grant',1)`)
    .run(id,id,fakeEnv.SPEAKING_OWNER_OPENAI_PROJECT,noticeHash);
  db.sqlite.prepare(`INSERT INTO speaking_declaration_contexts
    (lineage_digest,context_digest,profile_id,expires_at,selected_until) VALUES(?,?,?,?,?)`)
    .run(id,session(id),id,startAt+86_400_000,startAt+86_400_000);
}
async function admitSpeakingCall(db,env,id,input,now,admitCall=admit) {
  const account=db.sqlite.prepare('SELECT email FROM user WHERE id=?').get(id);
  const identity=account && {account:id,recipient:account.email,kind:'access',session:session(id),generation:1,verifiedAt:1,until:startAt+86_400_000};
  return admitCall(db,env,id,input,now,{identity,expectedRevision:1});
}

function setup(t,locale='de-DE',through='0051') {
  const db=memoryDb({through});
  t.after(()=>db.sqlite.close());
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thử','skill','active','language',?,?,'t','t')`).run(subject,learner,locale,learner);
  verifiedProfile(db,learner);
  return db;
}

function startInput(extra={}) {
  return startSpeakingInput.parse({requestId:crypto.randomUUID(),subjectId:subject,assignmentId:null,consentVersion:2,offer,...extra});
}

test('a reconnect at 4:59 keeps the original deadline and a late provider answer is hung up',()=>{
  const initial=newCallControl(1_000);
  const beginning=callControl(initial,{type:'connect',generation:0},1_000);
  assert.equal(beginning.state.generation,1);
  assert.equal(beginning.state.deadlineAt,301_000);
  assert.deepEqual(beginning.effects,[{type:'create',generation:1}]);
  const started=callControl(beginning.state,{type:'created',generation:1,providerId:'live_first'},2_000);
  assert.equal(started.state.phase,'active');
  const reconnect=callControl(started.state,{type:'connect',generation:1},300_000);
  assert.equal(reconnect.state.generation,2);
  assert.equal(reconnect.state.deadlineAt,301_000);
  assert.deepEqual(reconnect.effects,[{type:'stop',providerId:'live_first'}]);
  const replacement=callControl(reconnect.state,{type:'stopped',providerId:'live_first'},300_100);
  assert.deepEqual(replacement.effects,[{type:'create',generation:2}]);
  const dispatched=callControl(replacement.state,{type:'dispatch',generation:2},300_100);
  const cutoff=callControl(dispatched.state,{type:'deadline'},301_000);
  assert.notEqual(cutoff.state.phase,'active');
  const late=callControl(cutoff.state,{type:'created',generation:2,providerId:'live_late'},301_010);
  assert.deepEqual(late.effects,[{type:'stop',providerId:'live_late'}]);
  assert.equal(late.state.deadlineAt,301_000);
  assert.notEqual(late.state.phase,'active');
  const stopped=callControl(late.state,{type:'stopped',providerId:'live_late'},301_020);
  assert.equal(stopped.state.phase,'closed');
  assert.deepEqual(callControl(stopped.state,{type:'connect',generation:2},301_021).effects,[]);
});

test('admission requires active ownership, consent, quota, and suppresses duplicate calls',async t=>{
  const db=setup(t,'zh-CN');
  const input=startInput();
  await assert.rejects(admitSpeakingCall(db,{...fakeEnv,SPEAKING_OWNER_PER_DAY:undefined},learner,input,startAt),{status:503});
  await assert.rejects(admitSpeakingCall(db,fakeEnv,'some-other-learner',input,startAt),{status:503});
  db.sqlite.exec('SAVEPOINT eligibility');
  db.sqlite.prepare("UPDATE user SET status='disabled' WHERE id=?").run(learner);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,input,startAt),{status:503});
  db.sqlite.prepare("UPDATE user SET status='active' WHERE id=?").run(learner);
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,input,startAt),{status:503});
  db.sqlite.exec('ROLLBACK TO eligibility; RELEASE eligibility');
  assert.throws(()=>startInput({consentVersion:0}));
  assert.throws(()=>startInput({consentVersion:1}));
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,{...input,consentVersion:1},startAt),{status:400});
  assert.throws(()=>startInput({offer:offer+'m=video 9 UDP/TLS/RTP/SAVPF 111\r\n'}));
  const first=await admitSpeakingCall(db,fakeEnv,learner,input,startAt);
  assert.equal(first.created,true);
  assert.equal(JSON.parse(first.call.scenario).locale,'zh-CN');
  assert.equal(first.call.deadline_at-first.call.started_at,300_000);
  assert.equal((await admitSpeakingCall(db,fakeEnv,learner,input,startAt+1000)).call.id,first.call.id);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt+1000),{status:409});
  await finishSpeakingControl(db,learner,first.call.id,'closed');
  const later=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt+1000);
  await finishSpeakingControl(db,learner,later.call.id,'closed');
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt+2000),{status:429});
});

test('provider accepts opaque safe session IDs and keeps ambiguous HTTP outcomes distinct',async()=>{
  const signal=new AbortController().signal;
  for (const [status,id,expected] of [[201,'newprefix_42',null],[201,'../wrong','invalid_answer'],[503,null,'http']]) {
    const provider=liveProvider('synthetic-fixture',async()=>Response.json({session:{id},transport:{type:'webrtc',sdp:offer}},{status}));
    const operation=provider.create(practiceTopic('de-DE'),offer,signal);
    if (!expected) assert.equal((await operation).id,id);
    else await assert.rejects(operation,error=>error instanceof LiveCreateError && error.uncertain && error.kind===expected && error.status===status);
  }
});

test('Live create and sideband never follow redirects in the Worker',async t=>{
  const warn=t.mock.method(console,'warn',()=>{});
  const requests=[];
  const provider=liveProvider('synthetic-fixture',async(_url,options)=>{
    requests.push(options);
    return new Response(null,{status:307,headers:{Location:'https://synthetic.invalid/never-fetch'}});
  });
  const signal=new AbortController().signal;
  await assert.rejects(provider.create(practiceTopic('de-DE'),offer,signal),{kind:'http',status:307,uncertain:true});
  assert.equal(await provider.attach('fixture_session',signal),null);
  assert.deepEqual(requests.map(options=>options.redirect),['manual','manual']);
  assert.equal(warn.mock.calls[0].arguments[1].status,307);
});

test('voice diagnostics distinguish timeouts and failed upgrades without logging payloads',async t=>{
  const warn=t.mock.method(console,'warn',()=>{});
  const signal=new AbortController().signal;
  const timedOut=AbortSignal.abort(new DOMException('private upstream content','TimeoutError'));
  const failingFetcher=async()=>{throw new Error('private upstream content');};
  const broken=liveProvider('synthetic-fixture',failingFetcher);
  await assert.rejects(broken.create(practiceTopic('de-DE'),offer,timedOut),{kind:'timeout',uncertain:true});
  await assert.rejects(broken.create(practiceTopic('de-DE'),offer,signal),{kind:'transport',uncertain:true});
  assert.equal(await broken.attach('fixture_session',timedOut),null);
  assert.equal(await broken.attach('fixture_session',signal),null);
  const upgrade=liveProvider('synthetic-fixture',async()=>new Response('private upstream content',{status:503}));
  assert.equal(await upgrade.attach('fixture_session',signal),null);
  const missing=liveProvider('synthetic-fixture',async()=>({status:101,webSocket:null}));
  assert.equal(await missing.attach('fixture_session',signal),null);
  const spurious=liveProvider('synthetic-fixture',async()=>({status:200,webSocket:new FixtureSocket()}));
  assert.equal(await spurious.attach('fixture_session',signal),null);
  assert.deepEqual(warn.mock.calls.map(({arguments:[message,{kind,status,elapsedMs}]})=>{
    assert.equal(message,'Speaking sideband upgrade failed');
    assert.ok(Number.isInteger(elapsedMs) && elapsedMs>=0);
    return [kind,status];
  }),[['timeout',undefined],['transport',undefined],['http',503],['missing_socket',101],['http',200]]);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(call=>call.arguments)),/private upstream content|synthetic-fixture|fixture_session/);
});

test('provider uses server-only WebRTC, restricts browser commands and never requests stored recordings',async()=>{
  const requests=[];
  const provider=liveProvider('synthetic-fixture',async(url,request)=>{
    requests.push({url,request});
    return Response.json({session:{id:'live_demo'},transport:{type:'webrtc',sdp:offer}});
  });
  const signal=new AbortController().signal;
  assert.deepEqual(await provider.create(practiceTopic('zh-CN'),offer,signal,'synthetic-trace'),{id:'live_demo',answer:offer});
  const body=JSON.parse(requests[0].request.body);
  assert.equal(body.session.store,false);
  assert.equal(requests[0].request.headers['X-Client-Request-Id'],'synthetic-trace');
  assert.equal(body.session.model,'gpt-live-1.1');
  assert.deepEqual(body.session.client.data_channel.allowed_client_events,[]);
  assert.ok(body.session.client.data_channel.allowed_server_events.every(item=>!item.type.includes('transcript')));
  assert.match(body.session.input[0].content[0].text,/Standard Mandarin/);
  assert.match(body.session.input[0].content[0].text,/redirect them to the task/);
  assert.equal(body.transport.sdp,offer);
  const socket=new FixtureSocket();
  const closed=provider.hangup('live_demo',signal,socket);
  assert.deepEqual(socket.commands,[{type:'session.close'}]);
  socket.message({type:'session.closed',session:{id:'live_demo'}});
  assert.equal(await closed,true);
  assert.equal(requests.length,1,'WebRTC closure must not call the SIP HTTP endpoint');
  const controller=new AbortController();
  const wrong=provider.hangup('live_demo',controller.signal,socket);
  socket.message({type:'session.closed',session:{id:'live_other'},usage:{seconds:4}});
  controller.abort();
  assert.equal(await wrong,false);
  assert.equal(await provider.hangup('live_demo',signal,null),false);
});

class FixtureSocket extends EventTarget {
  commands=[];
  send(body){
    const command=JSON.parse(body);
    this.commands.push(command);
    if (command.type==='session.input_audio.mute' || command.type==='session.input_audio.unmute')
      this.message({type:command.type+'d',client_event_id:command.event_id,event_id:'fresh-synthetic-response'});
  }
  close(){queueMicrotask(()=>this.dispatchEvent(new Event('close')));}
  message(body){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(body)}));}
}

function roomStorage() {
  const values=new Map();
  let at=null, tail=Promise.resolve();
  return {
    values,get alarmAt(){return at;},
    storage:{
      async get(key){return structuredClone(values.get(key));},
      async put(key,value){values.set(key,structuredClone(value));},
      async setAlarm(value){at=value;},
      async deleteAlarm(){at=null;},
    },
    blockConcurrencyWhile(callback) {
      const step=tail.then(callback);
      tail=step.catch(()=>{});
      return step;
    },
    waitUntil(){}
  };
}

test('an alarm in a restarted room fences a late replacement and hangs up both known transports',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage(), stopped=[], sockets=[];
  let now=startAt, entersCreate, deliverAnswer;
  const reached=new Promise(resolve=>{entersCreate=resolve;});
  const late=new Promise(resolve=>{deliverAnswer=resolve;});
  let creationCount=0;
  const fake={
    async create(){
      assert.equal(storage.alarmAt,Math.min(call.deadline_at,now+2500));
      if (++creationCount===1) return {id:'live_first',answer:offer};
      entersCreate();
      return late;
    },
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(id){
      stopped.push(id);
      if (id==='live_first') sockets[0].message({type:'session.closed',session:{id},usage:{seconds:299}});
      return true;
    },
  };
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...extra})}));
  const opened=await send('connect',{generation:0,offer});
  assert.equal(opened.status,200);
  const started=await opened.json();
  assert.equal(started.generation,1);
  assert.equal(started.deadlineAt,startAt+300_000);
  now=startAt+299_000;
  const reconnect=send('reconnect',{generation:1,offer});
  await reached;
  assert.deepEqual(stopped,['live_first']);
  now=startAt+300_000;
  const restarted=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  await restarted.alarm();
  deliverAnswer({id:'live_late',answer:offer});
  assert.equal((await reconnect).status,409);
  assert.deepEqual(stopped,['live_first','live_late']);
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
  const current=await (await send('status')).json();
  assert.equal(current.deadlineAt,startAt+300_000);
  assert.equal(current.usageConfirmed,false);
  assert.equal(current.usageSeconds,299);
  assert.ok(!JSON.stringify([...storage.values]).includes(offer));
});

test('both locales distinguish supported evidence and restore only the single permitted result',async t=>{
  for (const [locale,request,speech] of [
    ['de-DE','Ich möchte meinen Termin verschieben','Donnerstag um halb elf passt'],
    ['zh-CN','我想改一下预约时间','星期四上午十点半可以'],
  ]) {
    const db=setup(t,locale);
    const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
    await finishSpeakingControl(db,learner,call.id,'closed');
    const part=(type,id,start,end,delta)=>readCaption(JSON.stringify({type,event_id:id,start_ms:start,end_ms:end,delta}));
    const asked=part('session.input_transcript.delta','e0',25,150,request);
    const prefix=locale==='de-DE' ? 'Ich kann Donnerstag ' : '我们可以安排星期四';
    const words=locale==='de-DE' ? 'um halb elf anbieten.' : '上午十点半。';
    const heard=part('session.output_transcript.delta','e1',200,280,prefix);
    const short=part('session.output_transcript.delta','e1b',280,360,words);
    const reply=part('session.input_transcript.delta','e2',1100,1450,speech);
    const response=part('session.output_transcript.delta','e3',1700,2200,'OK');
    const fragments=[asked,reply,short,heard,heard,response].reduce(captionFragments,[]);
    const observation={...emptySpeakingEvidence(),observed:true};
    const played=[{fromMs:200,toMs:360}];
    assert.equal(fragments.length,5);
    const evaluate=(parts=fragments,client=played,provider=played,prior=observation)=>
      markSpeakingEvidence(prior,parts,locale,client,provider);
    const evidence=evaluate();
    assert.equal(classifySpeakingEvidence(evaluate([heard,short,reply,response]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate(fragments,[{fromMs:420,toMs:650}]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate(fragments,[]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate(fragments,played,[]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate(fragments.filter(line=>line.id!=='e3')),'thu-5-1030'),'insufficient');
    const correction=part('session.input_transcript.delta','correction',1460,1520,locale==='de-DE' ? ' nicht' : '不行');
    const corrected=evaluate(captionFragments(fragments,correction),played,played,evidence);
    assert.equal(classifySpeakingEvidence(corrected,'thu-5-1030'),'insufficient');
    const negated=part('session.input_transcript.delta','e0',25,150,locale==='de-DE'
      ? 'Ich möchte meinen Termin nicht verschieben' : '我想改一下预约时间，但不可以');
    assert.equal(classifySpeakingEvidence(evaluate([negated,heard,short,reply,response]),'thu-5-1030'),'insufficient');
    const goodbye=part('session.input_transcript.delta','goodbye',2500,2850,locale==='de-DE'
      ? 'Danke, tschüss!' : '谢谢，再见！');
    assert.equal(classifySpeakingEvidence(evaluate([...fragments,goodbye]),'thu-5-1030'),'independent');
    const newProposal=part('session.input_transcript.delta','altered-schedule',2500,2850,locale==='de-DE'
      ? 'Mittwoch um halb elf passt mir.' : '星期三上午十点半可以。');
    const acknowledgedCorrection=part('session.output_transcript.delta','ack2',3050,3300,'OK');
    assert.equal(classifySpeakingEvidence(evaluate([...fragments,newProposal,acknowledgedCorrection]),'thu-5-1030'),'insufficient');
    for (const other of (locale==='de-DE'
      ? ['Donnerstag um halb elf?', 'Donnerstag um halb elf bin ich schon verplant', 'Donnerstag um halb elf hätte ich keine Zeit']
      : ['星期四上午十点半吗？','星期四上午十点半我没空','星期四上午十点半不方便'])) {
      const wrong=part('session.input_transcript.delta','e2',1100,1450,other);
      assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,wrong,response]),'thu-5-1030'),'insufficient');
    }
    assert.equal(classifySpeakingEvidence(evidence,'thu-5-1030'),'independent');
    const repeatRequest=part('session.input_transcript.delta','repeat-request',420,540,locale==='de-DE' ? 'Wie bitte?' : '请再说一遍。');
    const repeatOffer=part('session.output_transcript.delta','repeat-offer',620,850,locale==='de-DE'
      ? 'Donnerstag um halb elf.' : '星期四上午十点半。');
    const repeated=[asked,heard,short,repeatRequest,repeatOffer,reply,response];
    assert.equal(classifySpeakingEvidence(evaluate(repeated,[{fromMs:620,toMs:850}],[...played,{fromMs:620,toMs:850}]),
      'thu-5-1030'),'assisted');
    assert.equal(classifySpeakingEvidence(evaluate(repeated,played,[...played,{fromMs:620,toMs:850}]),
      'thu-5-1030'),'assisted');
    assert.equal(classifySpeakingEvidence(evaluate([asked,repeatRequest,repeatOffer,reply,response],
      [{fromMs:620,toMs:850}],[{fromMs:620,toMs:850}]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,repeatOffer,reply,response],
      [{fromMs:620,toMs:850}],[...played,{fromMs:620,toMs:850}]),'thu-5-1030'),'insufficient');
    const unsolicited=part('session.output_transcript.delta','unrequested-repeat',1200,1430,locale==='de-DE'
      ? 'Donnerstag um halb elf.' : '星期四上午十点半。');
    const delayedAnswer=part('session.input_transcript.delta','after-unrequested-repeat',1900,2250,speech);
    const delayedAck=part('session.output_transcript.delta','delayed-ack',2600,2850,'OK');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,unsolicited,delayedAnswer,delayedAck],
      [{fromMs:1200,toMs:1430}],[...played,{fromMs:1200,toMs:1430}]),'thu-5-1030'),'insufficient');
    const withdrawn=part('session.input_transcript.delta','withdrawn',420,540,locale==='de-DE'
      ? 'Lassen wir den Termin unverändert.' : '我们还是按原来的时间吧。');
    const beforeOffer=part('session.input_transcript.delta','pre-offer-withdrawal',155,190,withdrawn.text);
    assert.equal(classifySpeakingEvidence(evaluate([asked,beforeOffer,heard,short,reply,response]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,withdrawn,repeatOffer,reply,response],
      [{fromMs:620,toMs:850}],[...played,{fromMs:620,toMs:850}]),'thu-5-1030'),'insufficient');
    const newTopic=part('session.input_transcript.delta','other-topic',155,190,locale==='de-DE'
      ? '. Sprechen wir lieber über die Bibliothek.' : '。我们先聊聊图书馆吧。');
    assert.equal(classifySpeakingEvidence(evaluate([asked,newTopic,heard,short,reply,response]),'thu-5-1030'),'insufficient');
    const invalidOffer=part('session.output_transcript.delta','denied-offer',200,360,locale==='de-DE'
      ? 'Donnerstag um halb elf ist leider nicht frei.' : '星期四上午十点半没有空。');
    const invalidAcknowledgment=part('session.output_transcript.delta','negative-ack',1700,2200,locale==='de-DE' ? 'Nein.' : '不行。');
    assert.equal(classifySpeakingEvidence(evaluate([asked,invalidOffer,reply,response]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,invalidAcknowledgment]),'thu-5-1030'),'insufficient');
    const mismatchedOffer=part('session.output_transcript.delta','other-offer',200,360,locale==='de-DE'
      ? 'Donnerstag um halb elf? Ich kann Freitag um zehn anbieten.' : '星期四上午十点半吗？我们可以安排星期五上午十点。');
    assert.equal(classifySpeakingEvidence(evaluate([asked,mismatchedOffer,reply,response]),'thu-5-1030'),'insufficient');
    const acceptedWithGoodbye=part('session.output_transcript.delta','positive-ack',1700,2200,locale==='de-DE'
      ? 'Einverstanden. Auf Wiedersehen!' : '好的。再见！');
    const combinedGoodbye=part('session.output_transcript.delta','comma-ack',1700,2200,locale==='de-DE'
      ? 'Einverstanden, auf Wiedersehen!' : '好的，再见！');
    const commaCorrection=part('session.output_transcript.delta','comma-correction',1700,2200,locale==='de-DE'
      ? 'Einverstanden, aber wir nehmen Freitag.' : '好的，不行，我们改成星期五。');
    const laterCorrection=part('session.output_transcript.delta','later-correction',3100,3600,locale==='de-DE'
      ? 'Nein, wir nehmen Freitag.' : '不行，我们改成星期五。');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,combinedGoodbye]),'thu-5-1030'),'independent');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,commaCorrection]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,response,laterCorrection]),'thu-5-1030'),'insufficient');
    const acceptedWithCorrection=part('session.output_transcript.delta','corrected-ack',1700,2200,locale==='de-DE'
      ? 'Einverstanden. Nein, wir nehmen Freitag.' : '好的。不行，我们改成星期五。');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,acceptedWithGoodbye]),'thu-5-1030'),'independent');
    assert.equal(classifySpeakingEvidence(evaluate([asked,heard,short,reply,acceptedWithCorrection]),'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence({...evidence,assisted:true},'thu-5-1030'),'assisted');
    assert.equal(classifySpeakingEvidence({...evidence,playback:false},'thu-5-1030'),'insufficient');
    assert.equal(classifySpeakingEvidence(evidence,null),'insufficient');
    const clock=new Date(startAt+1000);
    const saved=await saveSpeakingResult(db,call,evidence,'thu-5-1030',true,clock);
    assert.equal(saved.level,'independent');
    assert.equal(saved.completedAssignment,0);
    assert.deepEqual(await saveSpeakingResult(db,call,emptySpeakingEvidence(),null,false,new Date(startAt+2000)),saved);
    const backup=await createBackup(db,learner,clock,'synthetic');
    assert.ok(!('speaking_calls' in backup.tables));
    assert.ok(!('scenario' in backup.tables.speaking_history[0]));
    const restored=memoryDb({through:'0051'});
    t.after(()=>restored.sqlite.close());
    restored.sqlite.exec(buildRestoreSql(backup, {legacyTargetWithoutSourceScope:true}));
    assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
    assert.equal(restored.sqlite.prepare('SELECT level FROM speaking_history').get().level,'independent');
  }
});

test('unknown creates keep the owner locked and known handles retry cleanup after room restart',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  let now=startAt, creates=0, hangups=0, deliver, entered;
  const enteredCreate=new Promise(resolve=>{entered=resolve;});
  const delayedAnswer=new Promise(resolve=>{deliver=resolve;});
  const storage=roomStorage();
  const fake={
    async create(){creates++;entered();return delayedAnswer;},
    async attach(){return null;},
    async hangup(id){
      assert.equal(id,'live_late');
      return ++hangups===2;
    },
  };
  const makeRoom=()=>new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(room,action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...extra})}));
  const inFlight=send(makeRoom(),'connect',{generation:0,offer});
  await enteredCreate;
  now=call.deadline_at;
  await makeRoom().alarm();
  assert.equal((await readCall(db,learner,call.id)).status,'uncertain');
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),now),{status:409});
  assert.equal((await send(makeRoom(),'connect',{generation:1,offer})).status,409);
  assert.equal(creates,1);
  deliver({id:'live_late',answer:offer});
  assert.equal((await inFlight).status,409);
  assert.equal(hangups,1);
  assert.equal(storage.alarmAt,now+2500);
  now+=2500;
  await makeRoom().alarm();
  assert.equal(hangups,2);
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
});

test('one verified explicit result completes only its assigned Speak row and allows request replay',async t=>{
  const db=setup(t);
  const id='la_12345678901234567890';
  const iso=new Date(startAt).toISOString();
  const day=iso.slice(0,10);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-demo','plan','daily','scheduled',?,?,?,40,'succeeded','job-demo',?,?,'2099')`).run(learner,subject,day,iso,iso);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-demo',?,5,?)`).run(id,learner,subject,day,JSON.stringify(practiceTopic('de-DE')),iso);
  const input=startInput({assignmentId:id});
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,input,startAt);
  const evidence={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:true};
  await assert.rejects(saveSpeakingResult(db,call,evidence,'thu-5-1030',true,new Date(startAt+1000)),{status:409});
  await finishSpeakingControl(db,learner,call.id,'closed');
  const first=await saveSpeakingResult(db,call,evidence,'thu-5-1030',true,new Date(startAt+2000));
  assert.equal(first.completedAssignment,1);
  assert.equal(first.level,'assisted');
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(id).completed_at,first.finishedAt);
  assert.deepEqual(await saveSpeakingResult(db,call,emptySpeakingEvidence(),null,false,new Date(startAt+4000)),first);
  assert.equal((await admitSpeakingCall(db,fakeEnv,learner,input,startAt+5000)).call.id,call.id);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput({assignmentId:id}),startAt+6000),{status:404});
});

test('switching issuance off preserves assigned, in-flight and saved rubric 2 while new free calls use v1',async t=>{
  const db=setup(t);
  const at=new Date(startAt);
  const day=at.toISOString().slice(0,10);
  const assignmentId='la_10000000000000000009';
  const v2Env={...fakeEnv,SPEAKING_RUBRIC_V2_ENABLED:'true',SPEAKING_OWNER_PER_DAY:'3'};
  const off={...v2Env,SPEAKING_RUBRIC_V2_ENABLED:undefined};
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-rubric','plan','daily','scheduled',?,?,?,40,'succeeded','job-rubric','t','t','2099')`).run(learner,subject,day);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-rubric',?,5,'t')`)
    .run(assignmentId,learner,subject,day,JSON.stringify(issueSpeakingScenario(practiceTopic('de-DE'),'true')));
  const input=startInput({assignmentId});
  const missing=await admitSpeakingCall(db,off,learner,input,startAt);
  assert.equal(JSON.parse(missing.call.scenario).rubricVersion,2);
  const oldProof={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:false};
  await assert.rejects(saveSpeakingResult(db,missing.call,{...oldProof,rubricVersion:2},'thu-5-1030',true,at),{status:409});
  await finishSpeakingControl(db,learner,missing.call.id,'closed',JSON.stringify({proof:oldProof}));
  const insufficient=await saveSpeakingResult(db,missing.call,oldProof,'thu-5-1030',true,at);
  assert.equal(insufficient.level,'insufficient');
  await assert.rejects(completeFromSpeakingResult(db,learner,missing.call.id,at),{status:409});
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(assignmentId).completed_at,null);

  const free=startInput();
  const {call}=await admitSpeakingCall(db,v2Env,learner,free,startAt+1000);
  assert.equal(JSON.parse(call.scenario).rubricVersion,2);
  assert.deepEqual(await admitSpeakingCall(db,off,learner,free,startAt+2000),{call,created:false});
  const proof={...oldProof,rubricVersion:2,assisted:true};
  await finishSpeakingControl(db,learner,call.id,'closed',JSON.stringify({proof}));
  const saved=await saveSpeakingResult(db,call,proof,'thu-5-1030',false,at);
  assert.equal(saved.level,'assisted');
  assert.deepEqual(await readSpeakingResult(db,learner,call.id),saved);
  assert.deepEqual(await saveSpeakingResult(db,call,oldProof,null,true,at),saved);
  assert.equal((await readCall(db,learner,call.id)).evidence,null);
  const next=await admitSpeakingCall(db,off,learner,startInput(),startAt+3000);
  assert.deepEqual(JSON.parse(next.call.scenario),practiceTopic('de-DE'));
  await finishSpeakingControl(db,learner,next.call.id,'closed',JSON.stringify({proof:oldProof}));
  assert.equal((await saveSpeakingResult(db,next.call,oldProof,'thu-5-1030',false,at)).level,'independent');
});

const clarificationAnchor=speakingInteractionItem.anchors.clarification;
const askedOnly={...clarificationAnchor.expected,clarification:'asked'};
const interactionProbes=[
  ...Object.entries(speakingInteractionItem.anchors),
  ['missing playback',{...speakingInteractionItem.anchors.relevant,played:false,
    expected:{taskRelevance:'relevant',heardReply:'unverified',clarification:'unobserved'},level:'insufficient'}],
  ['repair not played',{...speakingInteractionItem.anchors.clarification,missRepair:true,
    expected:{taskRelevance:'relevant',heardReply:'replied',clarification:'asked'}}],
  ['hint',{...speakingInteractionItem.anchors.relevant,hint:true,level:'assisted'}],
  ['natural clarification',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(3,'Meinen Sie damit zehn Uhr dreißig?')}],
  ['explicit acknowledgment followed by courtesy',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Vielen Dank.','Auf Wiedersehen.']}],
  ['unrelated closing conversation',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Die Ausstellung war übrigens sehr schön.','Das freut mich.'],expected:askedOnly}],
  ['generic response to confirmation',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(-1,'Okay.'),expected:askedOnly}],
  ['withdrawal despite a later okay',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Das passt mir doch nicht.','Okay.'],expected:askedOnly}],
  ['rejection after courtesy',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Danke.','Das ist leider nicht mehr möglich.'],expected:askedOnly}],
  ['okay for a separate request',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines.slice(0,-1),'Haben Sie noch eine Frage?','Bitte schicken Sie mir das Programm.','Okay.'],
    expected:askedOnly}],
  ['irrelevant question after offer',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(3,'Meinen Sie damit den Preis für den Ton?'),
    expected:{...clarificationAnchor.expected,clarification:'unobserved'}}],
  ['time question outside the offer context',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(2,'Der Kurs findet im Erdgeschoss statt.').with(3,'Meinen Sie damit zehn Uhr dreißig?'),
    expected:{...clarificationAnchor.expected,clarification:'unobserved'}}],
  ['no acknowledgment',{...clarificationAnchor,lines:clarificationAnchor.lines.slice(0,-1),expected:askedOnly}],
  ['partner rejects the confirmation',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(-1,'Nein, der Termin ist leider schon vergeben.'),expected:askedOnly}],
  ['partner rejects after acknowledgment without naming the slot',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Danke.','Das geht doch nicht.'],expected:askedOnly}],
  ['learner withdraws after acknowledgment',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Nein, ich bleibe doch beim alten Termin.','Okay.'],expected:askedOnly}],
  ['learner confirms a different time after acknowledgment',{...clarificationAnchor,
    lines:[...clarificationAnchor.lines,'Donnerstag um halb zwölf passt mir.','Einverstanden.'],expected:askedOnly}],
  ['contradiction within the confirmation turn',{...clarificationAnchor,
    lines:clarificationAnchor.lines.with(5,'Donnerstag um halb elf passt mir. Nein, doch nicht.'),expected:askedOnly}],
];

for (const [label,probe] of interactionProbes) test('mock rescheduling call scores interaction independently: '+label,async t=>{
  const item=speakingInteractionItem;
  const db=setup(t,item.scenario.locale,'0102');
  const day=new Date(startAt).toISOString().slice(0,10);
  const assignmentId='la_10000000000000000019';
  const jobId='job-'+item.variantId;
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded',?,'t','t','2099')`).run(jobId,learner,subject,day,jobId);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak',?,?,5,'t')`).run(assignmentId,learner,subject,day,jobId,JSON.stringify(item.scenario));
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput({assignmentId}),startAt);
  const storage=roomStorage(), socket=new FixtureSocket();
  let now=startAt, creates=0, closes=0;
  const fake={
    async create(scenario){
      assert.deepEqual(scenario,item.scenario);
      creates++;
      return {id:'live_synthetic_reschedule',answer:offer};
    },
    async attach(){return socket;},
    async hangup(){closes++;return true;},
  };
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(action,body={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...body})}));
  assert.equal((await send('connect',{generation:0,offer})).status,200);
  if (probe.hint) assert.equal((await send('hint',{generation:1})).status,200);
  const playback=[];
  for (const [index,delta] of probe.lines.entries()) {
    const fromMs=300+index*1600, toMs=fromMs+500;
    const partner=index%2===0;
    if (partner) {
      socket.message({type:'session.output_audio.delta',start_ms:fromMs,end_ms:toMs,delta:'discarded-fake-audio'});
      if (probe.played!==false && !(probe.missRepair && index===4)) playback.push({generation:1,fromMs,toMs});
    }
    socket.message({type:`session.${partner ? 'output' : 'input'}_transcript.delta`,
      event_id:'fixture'+index,start_ms:fromMs,end_ms:toMs,delta});
  }
  now+=20_000;
  assert.equal((await send('end',{playback})).status,200);
  assert.equal(creates,1);
  assert.equal(closes,1);
  const closed=await readCall(db,learner,call.id);
  assert.equal(closed.status,'closed');
  const kept=readKeptEvidence(closed.evidence);
  assert.deepEqual(kept.proof.interaction,{version:item.interactionVersion,...probe.expected});
  assert.equal(kept.proof.assisted,Boolean(probe.hint));
  assert.equal(kept.delivery,null);
  assert.doesNotMatch(closed.evidence,/Töpferkurs|Ausstellung|halb elf|fake-audio|live_synthetic_reschedule|transcript/);
  const saved=await saveSpeakingResult(db,closed,kept.proof,item.answer,false,new Date(now),kept.delivery);
  assert.equal(saved.level,probe.level);
  assert.equal(saved.completedAssignment,0);
  assert.equal(saved.delivery,null);
  assert.doesNotMatch(saved.feedback,/phát âm|ngữ điệu|Töpferkurs|Ausstellung|halb elf/);
  const quality=saved.feedback.split('\n').find(line=>line.startsWith('Chất lượng tương tác · '));
  const clarificationRemark={resolved:'đã hỏi rõ và xác nhận.',asked:'đã hỏi rõ.',unobserved:'chưa ghi nhận hỏi rõ.'};
  assert.ok(quality?.endsWith(clarificationRemark[probe.expected.clarification]));
  assert.deepEqual(await saveSpeakingResult(db,closed,emptySpeakingEvidence(),null,true,new Date(now+1000)),saved);
  assert.deepEqual(await readSpeakingResult(db,learner,call.id),saved);
  assert.equal((await readCall(db,learner,call.id)).evidence,null);
});

test('the personal pilot, retention and daily cap are required for admission',async t=>{
  const db=setup(t);
  for (const binding of ['SPEAKING_OWNER_PILOT','SPEAKING_OWNER_RETENTION','SPEAKING_OWNER_PER_DAY']) {
    await assert.rejects(admitSpeakingCall(db,{...fakeEnv,[binding]:undefined},learner,startInput(),startAt),{status:503});
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,0);
});

test('a reserved call cannot reach the provider after the pilot or retention safeguard is disabled',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  for (const binding of ['SPEAKING_OWNER_PILOT','SPEAKING_OWNER_RETENTION']) {
    const room=new SpeakingCallRoom(roomStorage(),{...fakeEnv,DB:db,[binding]:'false'},
      ()=>assert.fail('provider factory called with live guard disabled'),()=>startAt);
    const command=action=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
      body:JSON.stringify({learner,id:call.id,ownerPermit:call.owner_permit_hash,action,generation:0,offer})}));
    assert.equal((await command('connect')).status,403);
    assert.equal((await command('reconnect')).status,403);
  }
  assert.equal((await readCall(db,learner,call.id)).status,'open');
});

test('a reservation with obsolete consent cannot create or reconnect a provider transport',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  db.sqlite.prepare('UPDATE speaking_calls SET consent_version=1 WHERE id=?').run(call.id);
  const room=new SpeakingCallRoom(roomStorage(),{...fakeEnv,DB:db},
    ()=>assert.fail('provider factory called with obsolete consent'),()=>startAt);
  for (const action of ['connect','reconnect']) {
    const response=await room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
      body:JSON.stringify({learner,id:call.id,ownerPermit:call.owner_permit_hash,action,generation:0,offer})}));
    assert.equal(response.status,403);
  }
  assert.equal((await readCall(db,learner,call.id)).status,'open');
});

test('missing create response retains a searchable trace and never pays for a blind retry',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  let count=0;
  const fake={
    async create(_scenario,_offer,_signal,trace){
      count++;
      assert.equal(trace,'lh-voice-'+call.id+'-1');
      assert.equal(db.sqlite.prepare('SELECT transport_trace_id FROM speaking_calls WHERE id=?').get(call.id).transport_trace_id,trace);
      throw new LiveCreateError(true);
    },
  };
  const room=new SpeakingCallRoom(roomStorage(),{...fakeEnv,DB:db},()=>fake,()=>startAt);
  const connect=()=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action:'connect',generation:0,offer})}));
  assert.equal((await connect()).status,503);
  assert.equal((await connect()).status,409);
  assert.equal((await readCall(db,learner,call.id)).status,'uncertain');
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt+300_000),{status:409});
  assert.equal(count,1);
});

for (const includeTail of [true,false]) test(
  'hangup followed by D1 failure and restart recovers usage with '+(includeTail ? 'valid and rejected' : 'only rejected')+' final playback',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage(), sockets=[];
  let now=startAt, fail=true;
  const transactional={...db,prepare(query){
    const statement=db.prepare(query);
    if (!query.startsWith('UPDATE speaking_calls SET status=CASE')) return statement;
    const run=statement.first;
    statement.first=async()=>{
      if (fail) {fail=false;throw new Error('synthetic D1 failure');}
      return run();
    };
    return statement;
  }};
  const fake={
    async create(){return {id:'live_demo',answer:offer};},
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(){return true;},
  };
  const newRoom=()=>new SpeakingCallRoom(storage,{...fakeEnv,DB:transactional},()=>fake,()=>now);
  const send=(room,action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...extra})}));
  const room=newRoom();
  assert.equal((await send(room,'connect',{generation:0,offer})).status,200);
  const event=(type,id,start,end,text)=>sockets[0].message({type,event_id:id,start_ms:start,end_ms:end,delta:text});
  event('session.input_transcript.delta','request',100,400,'Ich möchte meinen Termin verschieben.');
  sockets[0].message({type:'session.output_audio.delta',start_ms:600,end_ms:900,delta:'do-not-store-reflected-audio'});
  event('session.output_transcript.delta','time',600,900,'Ich kann Donnerstag um halb elf anbieten.');
  event('session.input_transcript.delta','reply',1500,2000,'Donnerstag um halb elf passt.');
  event('session.output_transcript.delta','ack',2200,2400,'Einverstanden.');
  now+=2300;
  await send(room,'playback',{generation:1,fromMs:600,toMs:800});
  assert.equal((await (await send(room,'end',{playback:[
    {generation:1,fromMs:0,toMs:300_000},{generation:2,fromMs:600,toMs:900},
    ...(includeTail ? [{generation:1,fromMs:780,toMs:900}] : []),
  ]})).json()).phase,'closing');
  assert.equal((await readCall(db,learner,call.id)).status,'open');
  assert.equal(storage.alarmAt,now+2500);
  sockets[0].close();
  now+=2500;
  const restarted=newRoom();
  await restarted.alarm();
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
  const proof=await (await send(restarted,'evidence')).json();
  assert.equal(classifySpeakingEvidence(proof.evidence,'thu-5-1030'),includeTail ? 'independent' : 'insufficient');
  await send(restarted,'captions',{generation:1});
  const supported=await (await send(restarted,'evidence')).json();
  assert.equal(classifySpeakingEvidence(supported.evidence,'thu-5-1030'),includeTail ? 'assisted' : 'insufficient');
  assert.equal((await (await send(restarted,'status')).json()).usageConfirmed,false);
  sockets.at(-1).message({type:'session.closed',session:{id:'live_demo'},usage:{seconds:41}});
  const finalized=await (await send(restarted,'status')).json();
  assert.equal(finalized.usageConfirmed,true);
  assert.equal(finalized.usageSeconds,41);
  assert.ok(!JSON.stringify([...storage.values]).includes('Donnerstag'));
  assert.ok(!JSON.stringify([...storage.values]).includes('do-not-store-reflected-audio'));
  now+=300_000;
  await restarted.alarm();
  assert.equal((await send(restarted,'evidence')).status,410);
});

test('a different rubric stays incomplete even with valid checkpoint evidence',async t=>{
  const db=setup(t);
  const old=memoryDb({through:'0046'});
  t.after(()=>old.sqlite.close());
  const oldBackup=await createBackup(old,learner,new Date(startAt),'synthetic-old');
  db.sqlite.exec(buildRestoreSql(oldBackup));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_history').get().n,0);
  // Restore replaces application state, so use a separate fixture for the old scenario.
  const second=setup(t);
  const iso=new Date(startAt).toISOString();
  const day=iso.slice(0,10);
  const id='la_12345678901234567890';
  second.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-demo','plan','daily','scheduled',?,?,?,40,'succeeded','job-demo',?,?,'2099')`).run(learner,subject,day,iso,iso);
  const scenario={...practiceTopic('de-DE'),goal:'Hỏi đường',criteria:['Hỏi đường','Nhắc lại tuyến đường']};
  delete scenario.assessmentVersion;
  second.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-demo',?,5,?)`).run(id,learner,subject,day,JSON.stringify(scenario),iso);
  const {call}=await admitSpeakingCall(second,fakeEnv,learner,startInput({assignmentId:id}),startAt);
  await finishSpeakingControl(second,learner,call.id,'closed');
  const possible={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:false};
  const result=await saveSpeakingResult(second,call,possible,'thu-5-1030',true,new Date(startAt+1000));
  assert.equal(result.level,'insufficient');
  assert.equal(result.completedAssignment,0);
  const backup=await createBackup(second,learner,new Date(startAt+2000),'compatibility');
  const restored=memoryDb({through:'0051'});
  t.after(()=>restored.sqlite.close());
  restored.sqlite.exec(buildRestoreSql(backup, {legacyTargetWithoutSourceScope:true}));
  const lane=async at=>(await readLanguageLanes(restored,learner,subject,at,['speak'])).find(row=>row.skill==='speak');
  assert.equal((await lane(day)).reason,'assigned_today');
  assert.equal((await lane('2026-03-30')).reason,'eligible');
  assert.equal((await readOpenSpeakingAssignments(restored,learner,day)).length,1);
  assert.equal((await readOpenSpeakingAssignments(restored,learner,'2026-03-30')).length,0);
  assert.equal((await readAssignmentSummaries(restored,learner,'2026-03-30')).find(row=>row.subjectId===subject)?.notStarted ?? 0,0);
  assert.equal((await readSpeakingAssignment(restored,learner,id,'2026-03-30')).id,id);
  const saved=restored.sqlite.prepare('SELECT completed_at,scenario FROM language_assignments WHERE id=?').get(id);
  assert.equal(saved.completed_at,null);
  assert.deepEqual(JSON.parse(saved.scenario),scenario);
});

test('concurrent admissions cannot exceed the household quota across individually verified adults',async t=>{
  const db=setup(t);
  const second='synthetic-second';
  const secondSubject='sub_bbbbbbbbbbbbbbbbbbbb';
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Second demo','second@example.test','learner','active',1)").run(second);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(second);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thứ hai','skill','active','language','zh-CN',?,'t','t')`).run(secondSubject,second,second);
  verifiedProfile(db,second);
  const capped={...fakeEnv,SPEAKING_OWNER_PER_DAY:'1'};
  const attempts=await Promise.allSettled([
    admitSpeakingCall(db,capped,learner,startInput(),startAt),
    admitSpeakingCall(db,capped,second,startInput({subjectId:secondSubject}),startAt),
  ]);
  assert.equal(attempts.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(attempts.find(result=>result.status==='rejected').reason.status,429);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM speaking_calls').get().n,1);
});

test('restart before a transport is armed releases the reservation without an outbound request',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  let now=startAt, enter, proceed, providerCalls=0;
  const entered=new Promise(resolve=>{enter=resolve;});
  const held=new Promise(resolve=>{proceed=resolve;});
  const transactional={...db,prepare(query){
    const statement=db.prepare(query);
    if (!query.startsWith('UPDATE speaking_calls SET transport_trace_id')) return statement;
    const run=statement.first;
    statement.first=async()=>{enter();await held;return run();};
    return statement;
  }};
  const storage=roomStorage();
  const fake={async create(){providerCalls++;throw new Error('Unarmed call must never reach the provider');}};
  const newRoom=(binding=db)=>new SpeakingCallRoom(storage,{...fakeEnv,DB:binding},()=>fake,()=>now);
  const inFlight=newRoom(transactional).fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action:'connect',generation:0,offer})}));
  await entered;
  now=call.deadline_at;
  await newRoom().alarm();
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
  proceed();
  assert.equal((await inFlight).status,503);
  assert.equal(providerCalls,0);
  assert.equal(db.sqlite.prepare('SELECT transport_trace_id FROM speaking_calls WHERE id=?').get(call.id).transport_trace_id,null);
  assert.equal((await admitSpeakingCall(db,fakeEnv,learner,startInput(),now)).created,true);
});

for (const playback of ['complete','late valid','late rejected']) test(
  'caption assistance and sealed proof survive restart with '+playback+' playback',async t=>{
  const missingTail=playback!=='complete';
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage(), sockets=[];
  let now=startAt, count=0;
  const fake={
    async create(){return {id:'live_demo'+(++count),answer:offer};},
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(){return true;},
  };
  const makeRoom=()=>new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(room,action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...extra})}));
  const first=makeRoom();
  assert.equal((await send(first,'connect',{generation:0,offer})).status,200);
  assert.equal((await send(first,'captions',{generation:1})).status,200);
  now+=2000;
  const second=makeRoom();
  assert.equal((await send(second,'reconnect',{generation:1,offer})).status,200);
  const socket=sockets.at(-1);
  socket.message({type:'session.output_audio.delta',start_ms:600,end_ms:900,delta:'discarded'});
  socket.message({type:'session.output_transcript.delta',event_id:'time',start_ms:600,end_ms:900,delta:'Ich kann Donnerstag um halb elf anbieten.'});
  socket.message({type:'session.input_transcript.delta',event_id:'request',start_ms:100,end_ms:400,delta:'Ich möchte den Termin verschieben.'});
  socket.message({type:'session.input_transcript.delta',event_id:'answer',start_ms:1300,end_ms:1800,delta:'Donnerstag um halb elf passt.'});
  socket.message({type:'session.output_transcript.delta',event_id:'ack',start_ms:2000,end_ms:2200,delta:'Einverstanden.'});
  assert.equal((await send(second,'playback',{generation:1,fromMs:600,toMs:900})).status,409);
  assert.equal((await send(second,'playback',{generation:2,fromMs:600,toMs:missingTail ? 800 : 900})).status,200);
  socket.message({type:'session.closed',session:{id:'live_demo2'},usage:{seconds:4}});
  const restarted=makeRoom();
  assert.equal((await send(restarted,'end',missingTail ? {playback:[
    {generation:1,fromMs:0,toMs:900},{generation:2,fromMs:700,toMs:300_000},
    ...(playback==='late valid' ? [{generation:2,fromMs:780,toMs:900}] : []),
  ]} : {})).status,200);
  const {evidence}=await (await send(makeRoom(),'evidence')).json();
  assert.equal(classifySpeakingEvidence(evidence,'thu-5-1030'),playback==='late rejected' ? 'insufficient' : 'assisted');
});

test('a provider-closed event without usage releases only the matching active WebRTC call',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage(), sockets=[];
  let n=0;
  const fake={
    async create(){return {id:'live_generation_'+(++n),answer:offer};},
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(){return true;},
  };
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>startAt);
  const send=(action,body={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...body})}));
  const phase=async()=>await (await send('status')).json();
  assert.equal((await send('connect',{generation:0,offer})).status,200);
  assert.equal((await send('reconnect',{generation:1,offer})).status,200);
  sockets[0].message({type:'session.closed',session:{id:'live_generation_1'},usage:{seconds:4}});
  sockets[1].message({type:'session.closed',session:{id:'wrong_session'}});
  assert.equal((await phase()).phase,'active');
  assert.equal((await readCall(db,learner,call.id)).status,'open');
  sockets[1].message({type:'session.closed',session:{id:'live_generation_2'}});
  const ended=await phase();
  assert.equal(ended.phase,'closed');
  assert.equal(ended.canClose,false);
  assert.equal(ended.usageConfirmed,false);
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
  assert.equal((await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt+1000)).created,true);
});

for (const reconnect of [false,true]) test(`rubric 2 seals retired exchanges with issuance off, reconnect=${reconnect}`,async t=>{
  const db=setup(t);
  const assignmentId='la_10000000000000000017';
  const day=new Date(startAt).toISOString().slice(0,10);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-discussion','plan','daily','scheduled',?,?,?,40,'succeeded','job-discussion','t','t','2099')`).run(learner,subject,day);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-discussion',?,5,'t')`)
    .run(assignmentId,learner,subject,day,JSON.stringify(issueSpeakingScenario(discussionTopic('de-DE'),'true')));
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput({assignmentId}),startAt);
  const storage=roomStorage(), sockets=[];
  let now=startAt+45_000;
  const fake={
    async create(){return {id:'live_discussion_'+(sockets.length+1),answer:offer};},
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(){return true;},
  };
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(action,body={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...body})}));
  const caption=(socket,who,id,from,to,delta)=>socket.message({
    type:`session.${who}_transcript.delta`,event_id:id,start_ms:from,end_ms:to,delta,
  });
  assert.equal((await send('connect',{generation:0,offer})).status,200);
  const first=sockets[0];
  if (reconnect) assert.equal((await send('hint',{generation:1})).status,200);
  const voice=async(socket,generation,at,question)=>{
    socket.message({type:'session.output_audio.delta',start_ms:at,end_ms:at+250,delta:'discarded'});
    caption(socket,'output','q'+at,at,at+250,question);
    caption(socket,'input','r'+at,at+400,at+700,'Ich war mit Freunden im Park.');
    assert.equal((await send('playback',{generation,fromMs:at,toMs:at+250})).status,200);
  };
  for (const [i,question] of ['Was hast du gemacht?','Warum?','Und morgen?'].entries()) await voice(first,1,300+i*1500,question);
  caption(first,'output','thanks',4800,5050,'Danke.');
  for (let i=0;i<105;i++) caption(first,'input','tail'+i,5500+180*i,5660+180*i,'Wort ');
  await send('status');
  assert.equal((await storage.storage.get('call')).proof.exchanges,3);
  if (reconnect) {
    now+=1000;
    assert.equal((await send('reconnect',{generation:1,offer})).status,200);
    assert.equal((await send('playback',{generation:1,fromMs:300,toMs:550})).status,409);
    caption(first,'output','old',300,550,'Warum?');
    await voice(sockets[1],2,300,'Was hast du gemacht?');
  }
  assert.equal((await send('end')).status,200);
  const kept=readKeptEvidence((await readCall(db,learner,call.id)).evidence);
  assert.equal(kept.proof.exchanges,reconnect ? 1 : 3);
  assert.equal(kept.proof.assisted,reconnect);
  assert.equal(classifyDiscussionEvidence(kept.proof),reconnect ? 'insufficient' : 'independent');
  assert.doesNotMatch(JSON.stringify(kept),/Wort|Park|transcript/);
});

test('usage collection expiry keeps unconfirmed transport identities through cleanup exhaustion',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage();
  const now=call.deadline_at+20_000;
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>({
    async attach(){return null;},
    async hangup(){return false;},
  }),()=>now);
  await storage.storage.put('call',{
    owner:learner,id:call.id,control:{...newCallControl(startAt),phase:'uncertain',generation:2,providerId:'current'},
    tries:5,cleanup:['current'],pendingUsage:{previous:{generation:1,until:now-1}},
    finalUsage:{},proof:emptySpeakingEvidence(),syncPending:false,
  });
  await room.alarm();
  const saved=await storage.storage.get('call');
  assert.equal(saved.tries,6);
  assert.deepEqual(saved.pendingUsage,{});
  assert.deepEqual(saved.unresolvedTransports,{previous:1});
  assert.equal((await readCall(db,learner,call.id)).status,'uncertain');
  const response=await room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,action:'expired-close-status'})}));
  assert.deepEqual(await response.json(),{pending:true,uncertain:true,canRetryClose:false});
});

for (const order of [['previous','current'],['current','previous']]) {
  test('exhausted cleanup keeps saved evidence across closure order '+order.join(', '),async t=>{
    const db=setup(t);
    const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
    const storage=roomStorage();
    const evidence=JSON.stringify({proof:{...emptySpeakingEvidence(),observed:true},delivery:null});
    db.sqlite.prepare("UPDATE speaking_calls SET status='uncertain', evidence=? WHERE id=?").run(evidence,call.id);
    await storage.storage.put('call',{
      owner:learner,id:call.id,control:{...newCallControl(startAt),phase:'uncertain',generation:2,providerId:'current'},
      tries:6,cleanup:['current'],pendingUsage:{},unresolvedTransports:{previous:1,current:2},
      finalUsage:{},proof:emptySpeakingEvidence(),syncPending:false,
    });
    const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>assert.fail('sideband acknowledgements need no provider request'),
      ()=>call.deadline_at);
    const jobs=[];
    storage.waitUntil=job=>jobs.push(job);
    const acknowledge=async(id,generation)=>{
      room.liveEvent(id,generation,JSON.stringify({type:'session.closed',session:{id}}));
      await Promise.all(jobs.splice(0));
    };
    await acknowledge('previous',2);
    assert.deepEqual((await storage.storage.get('call')).unresolvedTransports,{previous:1,current:2});
    for (const [index,id] of order.entries()) {
      await acknowledge(id,id==='current' ? 2 : 1);
      const saved=await readCall(db,learner,call.id);
      assert.equal(saved.status,index===0 ? 'uncertain' : 'closed');
      assert.equal(saved.evidence,evidence);
    }
  });
}

for (const action of ['status','end']) {
  test('a traced reservation with missing room state remains pending on '+action,async t=>{
    const db=setup(t);
    const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
    await recordSpeakingTransportTrace(db,learner,call.id,'fixture-trace');
    const room=new SpeakingCallRoom(roomStorage(),{...fakeEnv,DB:db},()=>assert.fail('trace alone cannot address a provider'),
      ()=>call.deadline_at);
    const send=(action)=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
      body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action})}));
    const response=await send(action);
    assert.equal(response.status,200);
    assert.equal((await response.json()).phase,'uncertain');
    assert.equal((await findPendingSpeakingCall(db,learner)).id,call.id);
    assert.deepEqual(await (await send('expired-close-status')).json(),{pending:true,uncertain:true,canRetryClose:false});
  });
}

test('late answers wait for authenticated sideband closure and count a terminal event only once',async t=>{
  const db=setup(t);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
  const storage=roomStorage();
  let now=startAt, receive, start, acceptDelay, attaching=false, announceAttach;
  const entered=new Promise(resolve=>{start=resolve;});
  const answer=new Promise(resolve=>{receive=resolve;});
  const attachment=new Promise(resolve=>{acceptDelay=resolve;});
  const attachStarted=new Promise(resolve=>{announceAttach=resolve;});
  const socket=new FixtureSocket();
  const fake={
    async create(){start();return answer;},
    async attach(){attaching=true;announceAttach();await attachment;return socket;},
    async hangup(id,_signal,verifiedSocket){
      assert.equal(attaching,true);
      assert.equal(verifiedSocket,socket);
      socket.message({type:'session.closed',session:{id},usage:{seconds:4}});
      return true;
    },
  };
  const makeRoom=()=>new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(room,action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,ownerPermit:call.owner_permit_hash,action,...extra})}));
  const room=makeRoom();
  const connecting=send(room,'connect',{generation:0,offer});
  await entered;
  now=call.deadline_at;
  await makeRoom().alarm();
  receive({id:'live_late',answer:offer});
  await attachStarted;
  assert.equal((await readCall(db,learner,call.id)).status,'uncertain');
  acceptDelay();
  assert.equal((await connecting).status,409);
  const final=await (await send(room,'status')).json();
  assert.equal(final.usageConfirmed,true);
  assert.equal(final.usageSeconds,4);
  assert.equal((await readCall(db,learner,call.id)).status,'closed');
});

test('older language notebooks use trusted intent or the canonical German track, with no writes to subject metadata',async t=>{
  const db=setup(t);
  const update=db.sqlite.prepare('UPDATE subjects SET legacy_track=?,learning_purpose=?,target_language=?,title=?,framework=?,status=? WHERE id=?');
  const scope={...fakeEnv,SPEAKING_OWNER_PER_DAY:'9'};
  for (const [index,track,purpose,language,title,framework,status,locale] of [
    [0,'Deutsch',null,null,'Thư viện',null,'active','de-DE'],
    [1,null,'language','zh-CN','Ga tàu',null,'active','zh-CN'],
    [2,null,null,null,'Deutsch và HSK','{"key":"zh-hsk"}','active',null],
    [3,'Deutsch','knowledge',null,'Ngữ pháp tiếng Đức',null,'active',null],
    [4,'Deutsch',null,null,'Thư viện',null,'paused',null],
  ]) {
    update.run(track,purpose,language,title,framework,status,subject);
    const input=startInput();
    await assert.rejects(admitSpeakingCall(db,scope,'other-profile',input,startAt),{status:503});
    if (!locale) {
      await assert.rejects(admitSpeakingCall(db,scope,learner,input,startAt),{status:404});
      continue;
    }
    const {call}=await admitSpeakingCall(db,scope,learner,input,startAt+index*1000);
    assert.equal(JSON.parse(call.scenario).locale,locale);
    assert.equal(call.deadline_at-call.started_at,300_000);
    await finishSpeakingControl(db,learner,call.id,'closed');
    const saved=await saveSpeakingResult(db,call,{...emptySpeakingEvidence(),observed:true,heard:true,playback:true},'thu-5-1030',true,new Date(startAt+5000));
    assert.match(saved.feedback,/Bạn chọn đúng giờ vừa nghe. Chưa ghi nhận đủ phần nói/);
    assert.equal(saved.completedAssignment,0);
    assert.deepEqual({...db.sqlite.prepare('SELECT learning_purpose,target_language FROM subjects WHERE id=?').get(subject)},
      {learning_purpose:purpose,target_language:language});
  }
  update.run('Deutsch',null,null,'Thư viện',null,'active',subject);
  for (let index=2;index<3;index++) {
    const {call}=await admitSpeakingCall(db,scope,learner,startInput(),startAt+index*1000);
    await finishSpeakingControl(db,learner,call.id,'closed');
  }
  await assert.rejects(admitSpeakingCall(db,scope,learner,startInput(),startAt+6000),{status:429});
});


test('an operator can release one expired unknown call without marking it closed or refunding quota',async t=>{
  const db=setup(t);
  const oldInput=startInput();
  const old=(await admitSpeakingCall(db,fakeEnv,learner,oldInput,startAt)).call;
  const releasedAt=old.deadline_at+60000;
  const abandon=db.sqlite.prepare('UPDATE speaking_calls SET abandoned_at=? WHERE id=?');
  assert.throws(()=>abandon.run(releasedAt,old.id),/expired uncertain/);
  const trace='synthetic-recovery-trace';
  assert.equal(await recordSpeakingTransportTrace(db,learner,old.id,trace),true);
  await finishSpeakingControl(db,learner,old.id,'uncertain');
  assert.throws(()=>abandon.run(old.deadline_at-1,old.id),/expired uncertain/);
  assert.throws(()=>db.sqlite.prepare("UPDATE speaking_calls SET abandoned_at=?,status='closed' WHERE id=?").run(releasedAt,old.id),/expired uncertain/);
  assert.equal((await findPendingSpeakingCall(db,learner)).id,old.id);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),releasedAt),{status:409});
  assert.equal(abandon.run(releasedAt,old.id).changes,1);
  assert.throws(()=>abandon.run(releasedAt+1,old.id),/only applies once/);
  const historical=await readCall(db,learner,old.id);
  assert.equal(historical.status,'uncertain');
  assert.equal(historical.abandoned_at,releasedAt);
  assert.equal(db.sqlite.prepare('SELECT transport_trace_id FROM speaking_calls WHERE id=?').get(old.id).transport_trace_id,trace);
  assert.equal(await findPendingSpeakingCall(db,learner),null);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,oldInput,releasedAt),{status:409});
  const room=new SpeakingCallRoom({}, {DB:db}, ()=>{assert.fail('provider invoked for an abandoned call');});
  const response=await room.fetch(new Request('https://unit.example',{method:'POST',
    body:JSON.stringify({learner,id:old.id,action:'reconnect',generation:1,offer})}));
  assert.equal(response.status,410);
  const next=(await admitSpeakingCall(db,fakeEnv,learner,startInput(),releasedAt+1)).call;
  assert.equal(next.abandoned_at,null);
  assert.equal(next.deadline_at-next.started_at,300000);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),releasedAt+2),{status:409});
  await finishSpeakingControl(db,learner,next.id,'closed');
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,startInput(),releasedAt+3),{status:429});
  // A genuine late terminal event may still record closure; its abandonment evidence persists.
  await finishSpeakingControl(db,learner,old.id,'closed');
  assert.equal((await readCall(db,learner,old.id)).abandoned_at,releasedAt);
});

test('a closed call keeps only booleans and delivery numbers until its result is saved; "Xong bài" stays explicit',async t=>{
  const db=setup(t);
  const id='la_22345678901234567890';
  const iso=new Date(startAt).toISOString();
  const day=iso.slice(0,10);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-demo','plan','daily','scheduled',?,?,?,40,'succeeded','job-demo',?,?,'2099')`).run(learner,subject,day,iso,iso);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-demo',?,5,?)`).run(id,learner,subject,day,JSON.stringify(practiceTopic('de-DE')),iso);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput({assignmentId:id}),startAt);
  assert.deepEqual(await latestSpeakingCall(db,learner,subject,id,day),{id:call.id,phase:'open',saved:false});
  const proof={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:false};
  const delivery={version:1,enough:true,speechMs:14560,turns:4,latencyMs:520,pauses:0,longestPauseMs:null,pitchRangeSt:4.4,
    ends:{fall:4,rise:0,level:0},syllablesPerSecond:4.9};
  // The room confirms the close (timeout or leaving the page) and keeps the evidence; a late delivery report updates it.
  await finishSpeakingControl(db,learner,call.id,'closed',JSON.stringify({proof}));
  await updateClosedEvidence(db,learner,call.id,JSON.stringify({proof,delivery}));
  const kept=db.sqlite.prepare('SELECT evidence FROM speaking_calls WHERE id=?').get(call.id).evidence;
  assert.deepEqual(readKeptEvidence(kept),{proof,delivery});
  assert.doesNotMatch(kept,/Guten|transcript|audio/i,'no words and no audio are kept');
  assert.equal(readKeptEvidence('{"proof":null}'),null);
  assert.equal(readKeptEvidence(JSON.stringify({proof,delivery:{...delivery,transcript:'x'}})).delivery,null,'a malformed summary is dropped');
  assert.deepEqual(await latestSpeakingCall(db,learner,subject,id,day),{id:call.id,phase:'closed',saved:false},'reopening finds it');

  // Saving shows the result but does not complete the exercise; the kept evidence is cleared in the same batch.
  const saved=await saveSpeakingResult(db,call,proof,'thu-5-1030',false,new Date(startAt+2000),delivery);
  assert.equal(saved.completedAssignment,0);
  assert.deepEqual(saved.delivery,delivery);
  assert.equal(db.sqlite.prepare('SELECT evidence FROM speaking_calls WHERE id=?').get(call.id).evidence,null);
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(id).completed_at,null);
  await updateClosedEvidence(db,learner,call.id,JSON.stringify({proof}));
  assert.equal(db.sqlite.prepare('SELECT evidence FROM speaking_calls WHERE id=?').get(call.id).evidence,null,'nothing is kept again after saving');
  // Another profile cannot complete it; the owner's explicit tap does, once.
  await assert.rejects(completeFromSpeakingResult(db,'someone-else',call.id,new Date(startAt+3000)),{status:409});
  const done=await completeFromSpeakingResult(db,learner,call.id,new Date(startAt+3000));
  assert.equal(done.completedAssignment,1);
  assert.equal(done.level,saved.level,'completing never changes the grade');
  assert.ok(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(id).completed_at);
  assert.equal((await completeFromSpeakingResult(db,learner,call.id,new Date(startAt+4000))).completedAssignment,1);
});

test('an insufficient result cannot complete the exercise, and earlier results keep their grade without delivery',async t=>{
  const db=setup(t);
  const id='la_32345678901234567890';
  const iso=new Date(startAt).toISOString();
  const day=iso.slice(0,10);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
    VALUES('job-demo','plan','daily','scheduled',?,?,?,40,'succeeded','job-demo',?,?,'2099')`).run(learner,subject,day,iso,iso);
  db.sqlite.prepare(`INSERT INTO language_assignments(id,learner_id,subject_id,learning_day,skill,job_id,scenario,est_minutes,created_at)
    VALUES(?,?,?,?,'speak','job-demo',?,5,?)`).run(id,learner,subject,day,JSON.stringify(practiceTopic('de-DE')),iso);
  const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput({assignmentId:id}),startAt);
  await finishSpeakingControl(db,learner,call.id,'closed');
  const saved=await saveSpeakingResult(db,call,emptySpeakingEvidence(),null,false,new Date(startAt+1000));
  assert.equal(saved.level,'insufficient');
  assert.equal(saved.delivery,null);
  await assert.rejects(completeFromSpeakingResult(db,learner,call.id,new Date(startAt+2000)),{status:409});
  assert.equal(db.sqlite.prepare('SELECT completed_at FROM language_assignments WHERE id=?').get(id).completed_at,null);
  // A row written before migration 0063 (no delivery column value) reads back unchanged.
  db.sqlite.prepare('UPDATE speaking_history SET delivery=NULL').run();
  assert.deepEqual(await readSpeakingResult(db,learner,call.id),saved);
});


const previousLearnTree = process.env.LEARN_CUTOVER_OLD_TREE;
test('a speaking call admitted by the exact prior version settles once on the compatible standby',
  {skip:!previousLearnTree}, async t=>{
    const old=await import(pathToFileURL(resolve(previousLearnTree,'lib/speaking/store.ts')).href);
    const db=setup(t);
    const input=startInput();
    const {call}=await admitSpeakingCall(db,fakeEnv,learner,input,startAt,old.admitSpeakingCall);
    assert.equal(JSON.parse(call.scenario).rubricVersion,undefined);
    const resumed=await admitSpeakingCall(db,fakeEnv,learner,input,startAt+1000);
    assert.equal(resumed.call.id,call.id);
    assert.equal(resumed.created,false);
    const proof={observed:true,playback:true,heard:true,requestedChange:true,replied:true,assisted:false};
    await finishSpeakingControl(db,learner,call.id,'closed',JSON.stringify({proof}));
    const saved=await saveSpeakingResult(db,call,proof,'thu-5-1030',false,new Date(startAt+2000));
    assert.equal(saved.level,'independent');
    assert.deepEqual(await saveSpeakingResult(db,call,emptySpeakingEvidence(),null,false,new Date(startAt+3000)),saved);
  });
