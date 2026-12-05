import {test} from 'node:test';
import assert from 'node:assert/strict';
import {callControl, newCallControl} from '../lib/speaking/control.ts';
import {memoryDb} from './d1-adapter.mjs';
import {admitSpeakingCall,finishSpeakingControl,readCall} from '../lib/speaking/store.ts';
import {practiceTopic,startSpeakingInput} from '../lib/speaking/contracts.ts';
import {captionFragments,classifySpeakingEvidence,emptySpeakingEvidence,markSpeakingEvidence,readCaption} from '../lib/speaking/evidence.ts';
import {liveProvider} from '../lib/speaking/live.ts';
import {saveSpeakingResult} from '../lib/speaking/results.ts';
import {SpeakingCallRoom} from '../build/speaking-call.ts';
import {createBackup} from '../lib/backup-store.ts';
import {buildRestoreSql} from '../lib/backup-contract.mjs';

const startAt=Date.parse('2026-03-29T08:00:00Z');
const learner='synthetic';
const subject='sub_aaaaaaaaaaaaaaaaaaaa';
const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
const fakeEnv={SPEAKING_ENABLED:'true',OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',SPEAKING_PER_LEARNER:'2',SPEAKING_PER_DAY:'3'};

function setup(t,locale='de-DE') {
  const db=memoryDb({through:'0047'});
  t.after(()=>db.sqlite.close());
  db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Demo learner','demo@example.test','learner','active',1)").run(learner);
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,learning_purpose,target_language,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ ngôn ngữ thử','skill','active','language',?,?,'t','t')`).run(subject,learner,locale,learner);
  return db;
}

function startInput(extra={}) {
  return startSpeakingInput.parse({requestId:crypto.randomUUID(),subjectId:subject,assignmentId:null,consentVersion:1,offer,...extra});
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
  const cutoff=callControl(replacement.state,{type:'deadline'},301_000);
  assert.notEqual(cutoff.state.phase,'active');
  const late=callControl(cutoff.state,{type:'created',generation:2,providerId:'live_late'},301_010);
  assert.deepEqual(late.effects,[{type:'stop',providerId:'live_late'}]);
  assert.equal(late.state.deadlineAt,301_000);
  assert.notEqual(late.state.phase,'active');
  const stopped=callControl(late.state,{type:'stopped',providerId:'live_late'},301_020);
  assert.equal(stopped.state.phase,'closed');
  assert.deepEqual(callControl(stopped.state,{type:'connect',generation:2},301_021).effects,[]);
});

test('admission requires explicit adult status, consent, quota, and suppresses duplicate calls',async t=>{
  const db=setup(t,'zh-CN');
  const input=startInput();
  await assert.rejects(admitSpeakingCall(db,{...fakeEnv,SPEAKING_PER_DAY:undefined},learner,input,startAt),{status:503});
  await assert.rejects(admitSpeakingCall(db,fakeEnv,'some-other-learner',input,startAt),{status:404});
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,input,startAt),{status:404});
  db.sqlite.prepare("DELETE FROM learner_settings WHERE user_id=?").run(learner);
  await assert.rejects(admitSpeakingCall(db,fakeEnv,learner,input,startAt),{status:404});
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,daily_target_minutes,updated,role,ai_budget) VALUES(?,45,'t','adult','{}')").run(learner);
  assert.throws(()=>startInput({consentVersion:0}));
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

test('provider uses server-only WebRTC, restricts browser commands and never requests stored recordings',async()=>{
  const requests=[];
  const provider=liveProvider('synthetic-fixture',async(url,request)=>{
    requests.push({url,request});
    return url.endsWith('/hangup') ? new Response(null,{status:204})
      : Response.json({session:{id:'live_demo'},transport:{type:'webrtc',sdp:offer}});
  });
  const signal=new AbortController().signal;
  assert.deepEqual(await provider.create(practiceTopic('zh-CN'),offer,signal),{id:'live_demo',answer:offer});
  const body=JSON.parse(requests[0].request.body);
  assert.equal(body.session.store,false);
  assert.equal(body.session.model,'gpt-live-1.1');
  assert.deepEqual(body.session.client.data_channel.allowed_client_events,[]);
  assert.match(body.session.input[0].content[0].text,/Standard Mandarin/);
  assert.equal(body.transport.sdp,offer);
  assert.equal(await provider.hangup('live_demo',signal),true);
  assert.match(requests[1].url,/\/live\/sessions\/live_demo\/hangup$/);
});

class FixtureSocket extends EventTarget {
  commands=[];
  send(body){this.commands.push(JSON.parse(body));}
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
      assert.equal(storage.alarmAt,call.deadline_at);
      if (++creationCount===1) return {id:'live_first',answer:offer};
      entersCreate();
      return late;
    },
    async attach(){const socket=new FixtureSocket();sockets.push(socket);return socket;},
    async hangup(id){
      stopped.push(id);
      if (id==='live_first') sockets[0].message({type:'session.closed',usage:{seconds:299}});
      return true;
    },
  };
  const room=new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,action,...extra})}));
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
  for (const [locale,speech] of [['de-DE','Donnerstag um halb elf'],['zh-CN','星期四上午十点半']]) {
    const db=setup(t,locale);
    const {call}=await admitSpeakingCall(db,fakeEnv,learner,startInput(),startAt);
    await finishSpeakingControl(db,learner,call.id,'closed');
    const part=(type,id,start,end,delta)=>readCaption(JSON.stringify({type,event_id:id,start_ms:start,end_ms:end,delta}));
    const heard=part('session.output_transcript.delta','e1',100,400,speech);
    const reply=part('session.input_transcript.delta','e2',500,750,speech);
    const fragments=captionFragments(captionFragments(captionFragments([],reply),heard),heard);
    assert.equal(fragments.length,2);
    const evidence=markSpeakingEvidence({...emptySpeakingEvidence(),observed:true,playback:true},fragments,locale);
    assert.equal(classifySpeakingEvidence(evidence,'thu-5-1030'),'independent');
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
    const restored=memoryDb({through:'0047'});
    t.after(()=>restored.sqlite.close());
    restored.sqlite.exec(buildRestoreSql(backup));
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
    async attach(){throw new Error('A late session must not attach');},
    async hangup(id){
      assert.equal(id,'live_late');
      return ++hangups===2;
    },
  };
  const makeRoom=()=>new SpeakingCallRoom(storage,{...fakeEnv,DB:db},()=>fake,()=>now);
  const send=(room,action,extra={})=>room.fetch(new Request('https://speaking-room.internal/control',{method:'POST',
    body:JSON.stringify({id:call.id,learner,action,...extra})}));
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
  const evidence={observed:true,playback:true,heard:true,replied:true,assisted:true};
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
