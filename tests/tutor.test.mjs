import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setAiControls } from '../lib/ai-controls.ts';
import { familyAccessError, listFamily, setTutorAddress, setTutorEnabled } from '../lib/admin/family.ts';
import { backupColumns, buildRestoreSql } from '../lib/backup-contract.mjs';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import { evidenceStrength as masteryStrength } from '../lib/learner-model/rules.ts';
import { recomputeSkill, skillEvidence } from '../lib/learner-model/recompute.ts';
import { readNotebookOverview } from '../lib/learner-model/overview.ts';
import { roadmapSignals } from '../lib/roadmap/progress.ts';
import { dueErrorRevisit } from '../lib/ai-jobs/error-revisit.ts';
import { reveal } from '../lib/lesson-v2/actions.ts';
import { appointmentError, seedErrorEvidence } from './fixtures/error-revisit.mjs';
import { lessonSummary } from '../lib/lesson-v2/summary.ts';
import { insertLessonV2 } from '../lib/lesson-v2/store.ts';
import { getTutor, postTutor, postTutorConfirmation } from '../lib/tutor/http.ts';
import { fakeTutorOpenAi } from '../lib/tutor/fake-openai.ts';
import { parseSubmission, readSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { answerTutor } from '../lib/tutor/openai.ts';
import { Miniflare } from 'miniflare';
import { memoryDb } from './d1-adapter.mjs';
const origin='http://localhost', learner={id:'child',name:'Private Name',email:'private@example.test'}, guardian={id:'guardian'}, stranger={id:'stranger'};
const subjectId='sub_aaaaaaaaaaaaaaaaaaaa';
const fixture=JSON.parse(readFileSync(new URL('../fixtures/contracts/lesson-v2/deutsch-modalverb.json',import.meta.url)));
const tutorMessage=(kind,text,step)=>JSON.stringify({kind,text,step})+'\n';
const selectedClue=fixture.items[1].hints[0];
const selectedStep={itemId:'i2',lessonHint:1};
async function setup(t, db = memoryDb(), lesson = fixture) {
  if (db.sqlite) t.after(()=>db.sqlite.close());
  const seed = `INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status) VALUES('child','Private Name','private@example.test',1,1,1,'learner','active');
    INSERT INTO learner_settings(user_id,updated,role,display_name) VALUES('child','t','child','Ếch');
    INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES('guardian','child','admin','t');
    INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at) VALUES('${subjectId}','child','Deutsch','skill','active','child','t','t');`;
  await db.batch(seed.split(';').filter(sql=>sql.trim()).map(sql=>db.prepare(sql)));
  const lessonId=await insertLessonV2(db,{learnerId:'child',subjectId,day:'2026-11-15',lesson});
  const queue=[];
  const ask=({user=learner,query='',referer=origin,fetcher=fakeTutorOpenAi,globalEnabled='true',...data}={})=>postTutor(new Request(origin+'/api/tutor'+query,{method:'POST',headers:{Origin:referer},body:JSON.stringify({lessonId,itemId:'i1',question:'Em nên bắt đầu thế nào?',...data})}),user,()=>db,
    {env:{ENVIRONMENT:'local',APP_ENV:'local',OPENAI_ENABLED:globalEnabled,OPENAI_SUBJECT_IDS:subjectId,OPENAI_API_KEY:'fixture',AI_QUEUE:{send:async body=>queue.push(body)}},prompt:'fixture',fetcher});
  const history=(viewer=learner,query='',enabled=true)=>getTutor(new Request(origin+'/api/lessons/'+lessonId+'/tutor'+query),viewer,()=>db,lessonId,enabled);
  const confirm=(turnId,viewer=learner,referer=origin)=>postTutorConfirmation(new Request(origin+'/api/lessons/'+lessonId+'/tutor',{
    method:'POST',headers:{Origin:referer},body:JSON.stringify({turnId}),
  }),viewer,()=>db,lessonId);
  return {db,ask,history,confirm,lessonId,queue};
}
test('authorization, lesson eligibility and question limits remain enforced',async t=>{
 const {db,ask,history,lessonId}=await setup(t);
 assert.equal((await ask({user:null})).status,401); assert.equal((await history(null)).status,401);
 assert.equal((await ask({referer:'https://elsewhere.test'})).status,403);
 for (const user of [stranger,guardian,{id:'admin',role:'admin'}]) assert.equal((await ask({user,query:'?learner=child'})).status,404);
 for(const question of [' '.repeat(500),'a'.repeat(501),'🙂'.repeat(501),'a\0b']) assert.equal((await ask({question})).status,400);
 assert.equal((await ask({itemId:'i99'})).status,404);
 db.sqlite.prepare("UPDATE learning_lessons SET completed_at='t' WHERE id=?").run(lessonId);
 assert.equal((await ask()).status,409);
});
test('API failure before any clue queues one open turn without recording help',async t=>{
 const {db,ask,queue,lessonId}=await setup(t);
 const response=await ask({fetcher:async()=>{throw Error('offline')}}); const text=await response.text();
 assert.match(text,/event: queued/); assert.match(text,/Gia sư đang bận/); assert.equal(queue.length,1);
 assert.equal((await ask()).status,409);
 assert.equal(db.sqlite.prepare('SELECT status FROM tutor_turns').get().status,'queued');
 assert.equal(db.sqlite.prepare('SELECT help_delivered FROM tutor_turns').get().help_delivered,0);
 assert.equal(db.sqlite.prepare("SELECT json_extract(support,'$.i1') AS level FROM learning_lessons WHERE id=?").get(lessonId).level,null);
});
test('guardian can read saved response and question with contact information redacted',async t=>{
 const {ask,history}=await setup(t);
 const response=await ask({question:'Liên hệ test@example.test hoặc +49 451 1234567'});
 assert.match(await response.text(),/event: delta[\s\S]*event: delta[\s\S]*event: done/);
 assert.equal((await history(stranger,'?learner=child')).status,404); assert.equal((await history(guardian)).status,404);
 const {turns}=await (await history(guardian,'?learner=child')).json();
 assert.match(turns[0].question,/\[email redacted\]/);assert.match(turns[0].question,/\[phone redacted\]/);assert.equal(turns[0].status,'answered');
});
test('the 21st turn in a lesson works alongside profile and guardian controls',async t=>{
 const {db,ask,history,lessonId}=await setup(t);
 assert.equal((await listFamily(db))[0].tutorEnabled,true);await setTutorEnabled(db,'child',false);assert.equal((await ask()).status,403);
 assert.equal((await history(guardian,'?learner=child')).status,200);await setTutorEnabled(db,'child',true);
 for(let n=0;n<21;n++) assert.match(await (await ask()).text(),/event: done/);
 assert.equal((await lessonSummary(db,'child',lessonId)).tutorTurns.length,21);
});
test('a child can use the tutor with the legacy flag off and history stays readable when OpenAI is off',async t=>{
 const {db,ask,history}=await setup(t);
 assert.match(await (await ask()).text(),/event: done/);
 await setAiControls(db,{OPENAI_ENABLED:'true'},subjectId,{ttsEnabled:true},'admin');
 assert.match(await (await ask()).text(),/event: done/);
 assert.equal((await ask({globalEnabled:'false',fetcher:()=>assert.fail('OpenAI is off')})).status,403);
 assert.equal((await (await history()).json()).enabled,true);
 const disabled=await (await history(learner,'',false)).json();
 assert.equal(disabled.enabled,false);
 assert.equal(disabled.turns.length,2);
});
test('backup restores tutor turns, confirmed help and older snapshots with defaults',async t=>{
 const {db,ask,history,confirm}=await setup(t);
 await (await ask({itemId:'i2'})).text();
 const {turns:[turn]}=await (await history()).json();
 assert.equal((await confirm(turn.id)).status,200);
 const snapshot={format:4,tables:Object.fromEntries(Object.keys(backupColumns).map(table=>[table,db.sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)?db.sqlite.prepare(`SELECT * FROM "${table}"`).all():[]]))};
 const target=memoryDb();t.after(()=>target.sqlite.close());target.sqlite.exec(buildRestoreSql(snapshot));
 assert.deepEqual(target.sqlite.prepare('SELECT * FROM tutor_turns').all(),snapshot.tables.tutor_turns);
 assert.deepEqual(target.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
 for(const row of snapshot.tables.tutor_turns) for(const field of ['input_tokens','output_tokens','cached_tokens','attempt_token','lease_expires_at','after_attempt_id','help_delivered','evidence','confirmed_at']) delete row[field];
 const old=memoryDb();t.after(()=>old.sqlite.close());old.sqlite.exec(buildRestoreSql(snapshot));
 assert.equal(old.sqlite.prepare('SELECT input_tokens FROM tutor_turns').get().input_tokens,null);
 assert.deepEqual({...old.sqlite.prepare('SELECT help_delivered,evidence,confirmed_at FROM tutor_turns').get()},{help_delivered:0,evidence:null,confirmed_at:null});
});

test('0080 preserves existing tutor text and existing attempt evidence without inferring confirmations',async t=>{
  const {db,lessonId,history}=await setup(t,memoryDb({through:'0078'}));
  const sql=db.sqlite;
  const legacy=sql.prepare(`INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,answer,status,created_at,after_attempt_id,help_delivered)
    VALUES(?,?,'i2','child','q',?,'answered','2026-11-15',?,?)`);
  legacy.run('historical',lessonId,'Old answer',null,0);
  legacy.run('preview',lessonId,'Cố lên nhé!','',1);
  const old=sql.prepare('SELECT * FROM tutor_turns ORDER BY id').all();
  sql.exec(readFileSync(new URL('../drizzle/0079_tutor_evidence.sql',import.meta.url),'utf8'));
  assert.deepEqual(sql.prepare('SELECT * FROM tutor_turns ORDER BY id').all().map(row=>({...row})),old.map(row=>({...row,evidence:null})));
  sql.exec(readFileSync(new URL('../drizzle/0080_tutor_confirmation.sql',import.meta.url),'utf8'));
  assert.deepEqual(sql.prepare('SELECT * FROM tutor_turns ORDER BY id').all().map(row=>({...row})),
    old.map(row=>({...row,evidence:null,confirmed_at:null})));
  assert.throws(()=>sql.exec("UPDATE tutor_turns SET evidence='invented'"));
  assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal((await (await history()).json()).turns[1].answer,'Cố lên nhé!');
  const {attempts:[attempt]}=await submitLesson(db,learner.id,lessonId,parseSubmission({
    itemIds:['i2'],draftRevision:0,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:fixture.items[1].solution}},
  }));
  assert.deepEqual([attempt.score,attempt.support,attempt.strength,attempt.tutor_evidence],[1,'none','E3','none']);
  sql.prepare("UPDATE attempts SET tutor_evidence='uncertain' WHERE id=?").run(attempt.id);
  const saved=await readSubmission(db,learner.id,
    sql.prepare('SELECT submission_id FROM attempts WHERE id=?').get(attempt.id).submission_id);
  assert.equal(saved.attempts[0].tutor_evidence,'uncertain');
  assert.equal(saved.attempts[0].strength,null);
  assert.throws(()=>sql.exec("UPDATE attempts SET tutor_evidence='invented'"));
});

test('tutor timing reports the pre-answer phases without learner content',async t=>{
 const {ask}=await setup(t);const entries=[];const original=console.info;
 console.info=x=>{try{entries.push(JSON.parse(x))}catch{}};
 try { assert.match(await (await ask()).text(),/event: done/); } finally { console.info=original; }
 const log=entries.find(entry=>entry.component==='tutor-timing');assert.ok(log);
 for(const key of ['body_ms','access_ms','notebook_ms','open_turn_ms']) assert.ok(Number.isFinite(log[key]) && log[key]>=0,key);
 assert.doesNotMatch(JSON.stringify(log),/Private Name|private@example\.test|Em nên bắt đầu/);
});

test('counts D1 calls on a successful tutor request before the model call',async t=>{
 const {db,lessonId}=await setup(t);let calls=0;const counted={...db,prepare(sql){const base=db.prepare(sql);const s={bind(...args){base.bind(...args);return s},async first(){calls++;return base.first()},async all(){calls++;return base.all()},async run(){calls++;return base.run()}};return s},async batch(stmts){calls++;return db.batch(stmts.map(s=>s._base??s))}};
 // Statements passed to batch must retain the adapter's SQL metadata.
 counted.prepare=sql=>{const base=db.prepare(sql),s={_base:base,bind(...args){base.bind(...args);return s},async first(){calls++;return base.first()},async all(){calls++;return base.all()},async run(){calls++;return base.run()}};return s};
 let beforeFetch=0;
 const req=new Request(origin+'/api/tutor',{method:'POST',headers:{Origin:origin},body:JSON.stringify({lessonId,itemId:'i1',question:'Gợi ý?'})});
 const response=await postTutor(req,learner,()=>counted,{env:{ENVIRONMENT:'local',APP_ENV:'local',OPENAI_ENABLED:'true',OPENAI_API_KEY:'fixture'},prompt:'fixture',fetcher:async (...args)=>{beforeFetch=calls;return fakeTutorOpenAi(...args)}});
 assert.match(await response.text(),/event: done/);
 assert.equal(beforeFetch,10);
});

test('atomic tutor support preserves stronger help',async t=>{
 const {db,ask,lessonId}=await setup(t);
 db.sqlite.prepare('UPDATE learning_lessons SET support=? WHERE id=?').run(JSON.stringify({i1:'solution'}),lessonId);
 assert.match(await (await ask()).text(),/event: done/);
 assert.equal(db.sqlite.prepare("SELECT json_extract(support,'$.i1') AS level FROM learning_lessons WHERE id=?").get(lessonId).level,'solution');
});

for (const mode of ['untyped refusal', 'no-help interrupted', 'provider refusal', 'CLUE plain refusal', 'CLUE plain refusal on retry', 'CLUE structured refusal', 'CLUE structured chưa thể refusal', 'CLUE truncated one-word hint', 'CLUE note', 'cancel before headers', 'cancel while reading']) {
  test(`tutor ${mode} leaves a correct attempt unaided`, async t=>{
    const {db,ask,history,lessonId,queue}=await setup(t);
    const encode=event=>`data: ${JSON.stringify(event)}\n\n`;
    const delta=text=>({type:'response.output_text.delta',delta:text});
    const failure={type:'response.failed'};
    const submit=(revision,answer)=>submitLesson(db,learner.id,lessonId,parseSubmission({
      itemIds:['i2'],draftRevision:revision,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer}},
    }));
    const miss=mode.endsWith('on retry') ? await submit(0,'miss') : undefined;
    if (mode.startsWith('cancel')) {
      const {promise:started,resolve:startedFetch}=Promise.withResolvers();
      const {promise:headers,resolve:sendHeaders}=Promise.withResolvers();
      const {promise:cancelled,resolve:cancelUpstream}=Promise.withResolvers();
      const {promise:reading,resolve:readingUpstream}=Promise.withResolvers();
      const upstream=new ReadableStream({
        pull(){readingUpstream();},
        cancel(){cancelUpstream();},
      },{highWaterMark:0});
      const response=await ask({itemId:'i2',fetcher:async(_url,{signal})=>{
        startedFetch(signal);
        if (mode==='cancel before headers') return headers;
        return new Response(upstream);
      }});
      const signal=await started;
      if (mode==='cancel while reading') await reading;
      await response.body.cancel();
      assert.equal(signal.aborted,true);
      sendHeaders(new Response(new ReadableStream({
        start(controller){
          controller.enqueue(new TextEncoder().encode(encode(delta('CLUE\n'+tutorMessage('hint',selectedClue,selectedStep)))+encode(failure)));
        },
        cancel(){cancelUpstream();},
      })));
      await cancelled;
    } else {
      const refusal='Con chưa nói đáp án nha. ';
      const entries={
        'provider refusal':{type:'response.refusal.delta',delta:refusal.trimEnd()},
        'untyped refusal':delta('ON_TOPIC\n'+refusal),
        'no-help interrupted':delta('NO_HELP\n'+refusal),
        'CLUE plain refusal':delta('CLUE\n'+refusal),
        'CLUE plain refusal on retry':delta('CLUE\n'+refusal),
        'CLUE structured refusal':delta('CLUE\n'+tutorMessage('hint',refusal)),
        'CLUE structured chưa thể refusal':delta('CLUE\n'+tutorMessage('hint','Con chưa thể nói đáp án nha.')),
        'CLUE truncated one-word hint':delta('CLUE\n'+tutorMessage('hint','Tìm')),
        'CLUE note':delta('CLUE\n'+tutorMessage('note','Con có thể giúp nếu cần.')),
      };
      const response=await ask({itemId:'i2',fetcher:async()=>new Response(encode(entries[mode])+encode(failure))});
      assert.doesNotMatch(await response.text(),/event: delta/);
    }
    if (mode.startsWith('cancel')) {
      for (let poll=0;poll<50 && db.sqlite.prepare('SELECT status FROM tutor_turns').get().status==='streaming';poll++)
        await new Promise(resolve=>setTimeout(resolve,1));
      assert.equal(db.sqlite.prepare('SELECT status FROM tutor_turns').get().status,'failed');
      assert.deepEqual(queue,[]);
    }
    assert.equal(db.sqlite.prepare('SELECT help_delivered FROM tutor_turns').get().help_delivered,0);
    const {attempts:[attempt]}=await submit(miss ? 1 : 0,fixture.items[1].solution);
    assert.deepEqual([attempt.result,attempt.score,attempt.support,attempt.strength],['correct',1,'none',miss ? 'E2' : 'E3']);
    if (miss) assert.deepEqual((await readSubmission(db,learner.id,miss.id)).attempts,miss.attempts);
    assert.equal((await (await history()).json()).turns[0].answer,null);
  });
}

test('workerd/D1 fences committed tutor clues to the submitted item slot', async t=>{
  const schema=memoryDb({through:'9999'});
  t.after(()=>schema.sqlite.close());
  const mf=new Miniflare({modules:true,script:'export default { fetch: () => new Response() }',
    d1Databases:{DB:'tutor-attempt-fixture'},compatibilityDate:'2026-05-15'});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  const definitions=schema.sqlite.prepare(`SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
     ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,rowid`).all();
  await db.batch(definitions.map(({sql})=>db.prepare(sql)));
  const {ask,history,confirm,lessonId,queue}=await setup(t,db);
  const answer=fixture.items[1].solution;
  const post=async(input)=>submitLesson(db,learner.id,lessonId,input);
  const input=(revision,text)=>parseSubmission({itemIds:['i2'],draftRevision:revision,
    clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:text}}});
  const state=result=>{
    const [a]=result.attempts;
    return [a.attempt_no,a.result,a.support,a.strength,a.correctionHidden];
  };
  const miss=input(0,'miss');
  assert.deepEqual(state(await post(miss)),[1,'incorrect','none','E0',true]);
  const first=(await post(miss)).attempts[0];
  assert.equal(first.correction,null);
  assert.ok(fixture.items[1].hints.length);
  const independent=input(1,answer);
  assert.deepEqual(state(await post(independent)),[2,'correct','none','E2',false]);

  const fetcherWithEvents=events=>async()=>new Response(events.map(event=>'data: '+JSON.stringify(event)+'\n\n').join(''));
  const delta=text=>({type:'response.output_text.delta',delta:text});
  const done={type:'response.completed',response:{status:'completed',usage:{input_tokens:1,output_tokens:1}}};
  for (const [mode,fetcher,expected] of [
    ['off-topic',fetcherWithEvents([delta('OFF_TOPIC\nChuyện khác.'),done]),0],
    ['blocked only',fetcherWithEvents([delta('CLUE\n'+tutorMessage('hint',answer)),done]),0],
    ['refusal only',fetcherWithEvents([delta('CLUE\n'+tutorMessage('hint','Con chưa nói đáp án nha.')),done]),0],
    ['chưa thể refusal only',fetcherWithEvents([delta('CLUE\n'+tutorMessage('hint','Con chưa thể nói đáp án nha.')),done]),0],
    ['neutral',fetcherWithEvents([delta('NO_HELP\n'+answer),done]),0],
  ]) {
    const stream=await (await ask({itemId:'i2',question:mode,fetcher})).text();
    assert.match(stream,/event: done/);
    assert.doesNotMatch(stream,new RegExp(answer));
    const row=await db.prepare(`SELECT help_delivered FROM tutor_turns WHERE lesson_id=? AND question=?`).bind(lessonId,mode).first();
    assert.equal(row.help_delivered,expected,mode);
  }
  const queued=(await ask({itemId:'i2',fetcher:async()=>new Response(null,{status:503})}));
  assert.match(await queued.text(),/event: queued/);
  assert.deepEqual(state(await post(input(2,answer))),[3,'correct','none','E2',false]);
  const env={OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic'};
  assert.equal(await answerTutor(db,env,queue.at(-1).tutorTurnId,'',undefined,
    ()=>assert.fail('stale queued turn called provider')),'ineligible');

  // Submit wins while the live turn is waiting for its first useful sentence.
  const lost=await ask({itemId:'i2',fetcher:async (...args)=>{
    assert.deepEqual(state(await post(input(3,answer))),[4,'correct','none','E2',false]);
    return fakeTutorOpenAi(...args);
  }});
  assert.doesNotMatch(await lost.text(),/event: delta|event: done/);

  let upstream;
  const encoder=new TextEncoder();
  const push=entry=>upstream.enqueue(encoder.encode('data: '+JSON.stringify(entry)+'\n\n'));
  const live=await ask({itemId:'i2',fetcher:async()=>new Response(new ReadableStream({
    start(controller) { upstream=controller; push(delta('CL')); push(delta('UE\n'+tutorMessage('hint',selectedClue,selectedStep))); },
  }))});
  const reader=live.body.getReader();
  const decoder=new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value),/event: turn/);
  const duringTurn=(await (await history()).json()).turns.at(-1);
  assert.equal(duringTurn.status,'streaming');
  assert.equal(duringTurn.answer,null);
  const sibling=parseSubmission({itemIds:['i1'],draftRevision:4,clientSubmissionId:crypto.randomUUID(),answers:{i1:{answer:'b'}}});
  assert.deepEqual(state(await post(sibling)),[1,'correct','none','E3',false]);
  push(done); upstream.close();
  assert.ok(decoder.decode((await reader.read()).value).includes(selectedClue));
  const delivered=(await (await history()).json()).turns.at(-1);
  assert.equal(delivered.confirmable,1);
  assert.equal((await confirm(delivered.id,stranger)).status,409);
  assert.equal((await confirm(delivered.id,learner,'https://elsewhere.test')).status,403);
  const confirmed=await confirm(delivered.id);
  assert.equal(confirmed.status,200);
  const receipt=await confirmed.json();
  assert.ok(receipt.confirmed_at);
  const assisted=input(5,answer);
  assert.deepEqual(state(await post(assisted)),[5,'correct','hint1','E1',false]);
  assert.match(decoder.decode((await reader.read()).value),/event: done/);
  assert.equal((await reader.read()).done,true);
  const {turns}=await (await history()).json();
  assert.equal(turns.at(-1).status,'answered');
  assert.equal(turns.at(-1).answer,selectedClue);
  assert.equal((await history(stranger,'?learner=child')).status,404);
  const replay=await post(assisted);
  assert.equal(replay.replayed,true);
  assert.deepEqual(state(replay),[5,'correct','hint1','E1',false]);
  assert.deepEqual(await (await confirm(delivered.id)).json(),receipt);
  const stale=(await (await history()).json()).turns.find(turn=>turn.question==='off-topic');
  assert.equal((await confirm(stale.id)).status,409);
  assert.deepEqual((await readSubmission(db,learner.id,(await post(miss)).id)).attempts[0],first);
  assert.deepEqual(state(await post(input(6,answer))),[6,'correct','none','E2',false]);
});

test('classifies the delivered text independently of authored hints and provider labels',async t=>{
  const rules = [
    'Put the main verb at the end in its infinitive form.',
    '把主要动词原形放在句末。',
    'Setze das Vollverb im Infinitiv ans Ende.',
    'Đặt động từ chính ở dạng nguyên mẫu cuối câu.',
  ];
  const unknown = [
    'Check which verb the modal governs.',
    '先找出情态动词，再检查它后面的动词。',
    'Prüfe, welches Verb vom Modalverb abhängt.',
    'Tìm động từ chính trước.',
  ];
  const pseudo = ['Tìm','Tìm.','Hãy tìm','Cố lên nhé!','Đáp án thì con xin giữ kín nha.',
    'Keep trying, you can do it!','再试一次，加油！','Ich verrate die Antwort nicht.'];
  const cases = [
    ...rules.flatMap(text=>[
      {text,saved:text,kind:'hint',step:selectedStep,want:'verified'},
      {text,kind:'note',want:'verified'},
    ]),
    ...unknown.map(text=>({text,kind:'note',want:'uncertain'})),
    ...pseudo.flatMap(text=>[
      {text,saved:text,kind:'hint',step:selectedStep,want:'uncertain'},
      {text,kind:'hint',step:selectedStep,want:'uncertain'},
    ]),
    {text:selectedClue,kind:'note',want:'verified'},
    {text:rules[0],kind:'note',prompt:'Sửa câu: Lena kocht heute Suppe.',want:'uncertain'},
    {text:`Con chưa giúp thêm về “${selectedClue}” nha.`,kind:'hint',step:selectedStep,want:'uncertain'},
  ];
  for (const {text,saved,kind,step,want,prompt} of cases) await t.test(`${want} ${kind} ${saved ? 'saved' : 'free'} ${text}`,async t=>{
    const lesson=structuredClone(fixture);
    if (saved) lesson.items[1].hints=[saved];
    if (prompt) lesson.items[1].prompt=prompt;
    assert.deepEqual(validateLessonPackage(lesson).issues,[]);
    const {db,ask,history,confirm,lessonId}=await setup(t,memoryDb(),lesson);
    const submit=(draftRevision,answer)=>submitLesson(db,learner.id,lessonId,parseSubmission({
      itemIds:['i2'],draftRevision,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer}},
    }));
    const miss=await submit(0,'miss');
    const entries=[
      {type:'response.output_text.delta',delta:'CLUE\n'+tutorMessage(kind,text,step)},
      {type:'response.completed',response:{status:'completed',usage:{input_tokens:1,output_tokens:1}}},
    ];
    const fetcher=async()=>new Response(entries.map(entry=>'data: '+JSON.stringify(entry)+'\n\n').join(''));
    const stream=await (await ask({itemId:'i2',fetcher})).text();
    assert.match(stream,/event: done/);
    const {turns:[turn]}=await (await history()).json();
    assert.deepEqual([turn.answer,turn.evidence],[text,want]);
    assert.equal(turn.confirmable,Number(want==='verified'));
    if (want==='uncertain') assert.equal((await confirm(turn.id)).status,409);
    const [attempt]=(await submit(1,lesson.items[1].solution)).attempts;
    const verified=want==='verified';
    const {help_delivered}=db.sqlite.prepare('SELECT help_delivered FROM tutor_turns').get();
    assert.deepEqual([help_delivered,attempt.result,attempt.score,attempt.support,attempt.strength,attempt.tutor_evidence],
      [Number(verified),'correct',1,'none','E2','none']);
    assert.deepEqual((await readSubmission(db,learner.id,miss.id)).attempts,miss.attempts);
    const [skill]=JSON.parse(db.sqlite.prepare("SELECT skill_ids FROM lesson_items WHERE lesson_id=? AND item_id='i2'").get(lessonId).skill_ids);
    const row=(await skillEvidence(db,learner.id,skill)).find(row=>row.id===attempt.id);
    assert.ok(row);
    assert.equal(masteryStrength(row),2);
  });
});

test('a complete-looking clue from a failed response is never published or counted',async t=>{
  const {db,ask,history,lessonId}=await setup(t);
  const entries=[
    {type:'response.output_text.delta',delta:'CLUE\n'+tutorMessage('hint',selectedClue,selectedStep)},
    {type:'response.failed'},
  ];
  const response=await ask({itemId:'i2',fetcher:async()=>new Response(entries.map(entry=>'data: '+JSON.stringify(entry)+'\n\n').join(''))});
  assert.doesNotMatch(await response.text(),/event: delta|event: done/);
  const {turns:[turn]}=await (await history()).json();
  assert.equal(turn.answer,null);
  const {attempts:[attempt]}=await submitLesson(db,learner.id,lessonId,parseSubmission({
    itemIds:['i2'],draftRevision:0,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:fixture.items[1].solution}},
  }));
  assert.deepEqual([attempt.result,attempt.score,attempt.support,attempt.strength],['correct',1,'none','E3']);
});

test('a completed clue without acknowledgement leaves a correct first answer independent',async t=>{
  const {db,ask,history,confirm,lessonId}=await setup(t);
  assert.match(await (await ask({itemId:'i2'})).text(),/event: done/);
  const {turns:[turn]}=await (await history()).json();
  assert.equal(turn.confirmable,1);
  const {attempts:[attempt]}=await submitLesson(db,learner.id,lessonId,parseSubmission({
    itemIds:['i2'],draftRevision:0,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:fixture.items[1].solution}},
  }));
  assert.deepEqual([attempt.score,attempt.support,attempt.strength,attempt.tutor_evidence],[1,'none','E3','none']);
  assert.equal((await confirm(turn.id)).status,409);
  assert.equal((await (await history()).json()).turns[0].confirmed_at,null);
});

test('saved help agrees across attempts, skill state, overview and roadmap',async t=>{
  for (const [mode, support, strength] of [
    ['dismissed','none','E3'], ['unconfirmed','none','E3'], ['generic','none','E3'],
    ['confirmed','hint1','E1'], ['hint1','hint1','E1'], ['solution','solution','E0'], ['after-submit','none','E3'],
  ]) await t.test(mode,async t=>{
    const {db,ask,history,confirm,lessonId}=await setup(t);
    const now = new Date('2026-03-27T15:00:00Z');
    const day = '2026-03-27';
    const skill = 'modal-fixture';
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES(?,?,?,'modalverb-infinitiv','Modalverb','active','user','t','t')`).run(skill,subjectId,learner.id);
    db.sqlite.prepare("UPDATE lesson_items SET skill_ids=json_array(?),stage='independent' WHERE lesson_id=? AND item_id='i2'").run(skill,lessonId);
    if (mode==='unconfirmed' || mode==='confirmed' || mode==='generic') {
      const fetcher = mode==='generic' ? async () => new Response([
        {type:'response.output_text.delta',delta:'CLUE\n'+tutorMessage('note','Cố lên nhé!')},
        {type:'response.completed',response:{status:'completed',usage:{input_tokens:1,output_tokens:1}}},
      ].map(entry=>'data: '+JSON.stringify(entry)+'\n\n').join('')) : fakeTutorOpenAi;
      assert.match(await (await ask({itemId:'i2',fetcher})).text(),/event: done/);
      const {turns:[turn]}=await (await history()).json();
      assert.equal(turn.confirmable,Number(mode!=='generic'));
      if (mode==='confirmed' || mode==='generic')
        assert.equal((await confirm(turn.id)).status,mode==='confirmed' ? 200 : 409);
    }
    if (mode==='hint1' || mode==='solution') await reveal(db,learner.id,lessonId,'i2',mode);
    const input=parseSubmission({
      itemIds:['i2'],draftRevision:0,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:fixture.items[1].solution}},
    });
    const saved=await submitLesson(db,learner.id,lessonId,input,now);
    const [attempt]=saved.attempts;
    const original=db.sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(attempt.id);
    const originalGrade=db.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(original.current_grade_id);
    assert.deepEqual([original.support,attempt.strength],[support,strength]);
    assert.equal(saved.evidencePending,undefined);
    if (mode==='after-submit') await reveal(db,learner.id,lessonId,'i2','solution');
    const [evidence]=await skillEvidence(db,learner.id,skill);
    assert.deepEqual([evidence.support,masteryStrength(evidence)],[support,Number(strength[1])]);
    const independent=support==='none';
    const state=db.sqlite.prepare('SELECT last_independent_at FROM skill_states WHERE skill_id=?').get(skill);
    assert.equal(state.last_independent_at,independent ? now.toISOString() : null);
    const overview=await readNotebookOverview(db,learner.id,subjectId,null,now);
    assert.deepEqual(overview.days.at(-1),{day,seconds:0,graded:Number(independent),correct:Number(independent)});
    assert.equal((await roadmapSignals(db,learner.id,subjectId,day)).independentSkills.has(skill),independent);
    assert.deepEqual(db.sqlite.prepare('SELECT * FROM attempts WHERE id=?').get(attempt.id),original);
    assert.deepEqual(db.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(original.current_grade_id),originalGrade);
    const replay=await submitLesson(db,learner.id,lessonId,input,now);
    assert.equal(replay.replayed,true);
    assert.equal(replay.attempts[0].strength,strength);
  });
});

test('error-revisit proof uses the same saved assistance on actual submitted mistakes',async t=>{
  for (const mode of ['unconfirmed','confirmed','hint1','solution','after-submit']) await t.test(mode,async t=>{
    const lesson={...fixture,contract:'lesson-package/3',knowledge:[]};
    const {db,ask,history,confirm,lessonId}=await setup(t,memoryDb(),lesson);
    const skill='appointment-fixture';
    const now=new Date('2026-03-27T15:00:00Z');
    const old=await insertLessonV2(db,{learnerId:learner.id,subjectId,day:'2026-03-26',lesson});
    db.sqlite.prepare("UPDATE subjects SET learning_purpose='language',target_language='de-DE',level='B1',curriculum='CEFR' WHERE id=?").run(subjectId);
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES(?,?,?,'appointment','Termin ändern','active','user','t','t')`).run(skill,subjectId,learner.id);
    db.sqlite.prepare("UPDATE learning_lessons SET language_skill='write' WHERE id IN (?,?)").run(old,lessonId);
    db.sqlite.prepare("UPDATE lesson_items SET skill_ids=json_array(?),stage='independent' WHERE lesson_id IN (?,?) AND item_id='i2'").run(skill,old,lessonId);
    seedErrorEvidence(db,{learner:learner.id,subject:subjectId,skill,lessonId:old,itemId:'i2',day:'2026-03-26'});
    if (mode==='unconfirmed' || mode==='confirmed') {
      assert.match(await (await ask({itemId:'i2'})).text(),/event: done/);
      const {turns:[turn]}=await (await history()).json();
      if (mode==='confirmed') assert.equal((await confirm(turn.id)).status,200);
    }
    if (mode==='hint1' || mode==='solution') await reveal(db,learner.id,lessonId,'i2',mode);
    const saved=await submitLesson(db,learner.id,lessonId,parseSubmission({
      itemIds:['i2'],draftRevision:0,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer:'Ich sage den Termin ab.'}},
    }),now);
    const [attempt]=saved.attempts;
    assert.equal(attempt.result,'incorrect');
    if (mode==='after-submit') await reveal(db,learner.id,lessonId,'i2','solution');
    const diagnosisJob = 'fixture-diagnosis';
    const stamp = now.toISOString();
    db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,expires_at)
      VALUES(?,'assess','submission','on_demand',?,?,'2026-03-27',50,'succeeded',?,?,?,?)`)
      .run(diagnosisJob,learner.id,subjectId,diagnosisJob,stamp,stamp,stamp);
    db.sqlite.prepare(`INSERT INTO attempt_diagnoses(id,job_id,attempt_id,learner_id,created_at,errors)
      VALUES('fixture-diagnosis-row',?,?,?,?,?)`)
      .run(diagnosisJob,attempt.id,learner.id,stamp,JSON.stringify([{label:appointmentError,category:'application',skillId:skill}]));
    db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(now.toISOString(),lessonId);
    await recomputeSkill(db,learner.id,skill,now);
    const job={kind:'plan',purpose:'daily',trigger:'scheduled',learner_id:learner.id,subject_id:subjectId,
      learning_day:'2026-03-29',language_plan:1,assignment_protocol:0,journey_version:0};
    const target=await dueErrorRevisit(db,job,{subjectId,sensitivity:'normal',slot:{eligibleForPrimary:true}},['write'],[]);
    assert.equal(target?.label,mode==='unconfirmed' || mode==='after-submit' ? appointmentError : undefined);
  });
});

test('reopening after interruption recovers the clue and only explicit confirmation counts',async t=>{
  const {db,ask,history,confirm,lessonId}=await setup(t);
  const submit=(revision,answer)=>submitLesson(db,learner.id,lessonId,parseSubmission({
    itemIds:['i2'],draftRevision:revision,clientSubmissionId:crypto.randomUUID(),answers:{i2:{answer}},
  }));
  const miss=await submit(0,'miss');
  const clue=selectedClue;
  const entries=[
    {type:'response.output_text.delta',delta:'CLUE\n'+tutorMessage('hint',clue,selectedStep)},
    {type:'response.completed',response:{status:'completed',usage:{input_tokens:1,output_tokens:1}}},
  ];
  const response=await ask({itemId:'i2',fetcher:async()=>new Response(entries.map(entry=>'data: '+JSON.stringify(entry)+'\n\n').join(''))});
  const reader=response.body.getReader();
  await reader.read();
  assert.ok(new TextDecoder().decode((await reader.read()).value).includes(clue));
  await reader.cancel();
  const {turns:[turn]}=await (await history()).json();
  assert.deepEqual([turn.status,turn.answer],['answered',clue]);
  assert.equal(turn.confirmed_at,null);
  assert.equal((await confirm(turn.id)).status,200);
  const {attempts:[retry]}=await submit(1,fixture.items[1].solution);
  assert.deepEqual([retry.result,retry.score,retry.support,retry.strength],['correct',1,'hint1','E1']);
  assert.deepEqual((await readSubmission(db,learner.id,miss.id)).attempts,miss.attempts);
});

test('history reports a single daily allowance shared across lessons',async t=>{
 const {db,ask,history,lessonId}=await setup(t);
 const insert=db.sqlite.prepare("INSERT INTO tutor_turns(id,lesson_id,item_id,learner_id,question,status,created_at) VALUES(?,?,'i1','child','q','answered',?)");
 const now=new Date().toISOString();
 for(let i=0;i<20;i++) insert.run('lesson_'+i,lessonId,now);
 let data=await (await history()).json(); assert.equal(data.remaining,60); assert.equal(data.limit,undefined);
 const other=await insertLessonV2(db,{learnerId:'child',subjectId,day:'2026-11-14',lesson:fixture});
 for(let i=0;i<60;i++) insert.run('other_'+i,other,now);
 data=await (await history()).json(); assert.equal(data.remaining,0);
 const refused=await ask();
 assert.equal(refused.status,409); assert.match((await refused.json()).error,/một câu.*80 lượt mỗi ngày/);
});

test('family address uses the admin gate and updates only the supplied field', async t => {
  const { db, history } = await setup(t);
  assert.equal(familyAccessError(null).status, 401);
  for (const user of [learner, guardian, { role: 'learner' }]) {
    assert.equal(familyAccessError(user).status, 403);
  }
  assert.equal(familyAccessError({ role: 'admin' }), null);

  await setTutorAddress(db, 'child', { self: 'em', call: 'chị Ếch' });
  await setTutorAddress(db, 'child', { call: ' chị Ếch mới ' });
  const [member] = await listFamily(db);
  assert.equal(member.tutorSelf, 'em');
  assert.equal(member.tutorCall, 'chị Ếch mới');
  const { displayName, self, call } = await (await history()).json();
  assert.deepEqual({ displayName, self, call }, { displayName: 'Ếch', self: 'em', call: 'chị Ếch mới' });

  for (const invalid of [{ self: 'tôi' }, { call: 'ông\nThắng' }, { call: 'ông\u2028Thắng' }, { call: 'ô'.repeat(31) }, {}]) {
    await assert.rejects(setTutorAddress(db, 'child', invalid), { status: 400 });
  }
  assert.throws(() => db.sqlite.exec("UPDATE learner_settings SET tutor_call='line' || char(10) || 'break'"), /CHECK/);
  await setTutorAddress(db, 'child', { self: null, call: null });
  const defaults = await (await history()).json();
  assert.equal(defaults.self, 'con');
  assert.equal(defaults.call, 'Ếch');
});
