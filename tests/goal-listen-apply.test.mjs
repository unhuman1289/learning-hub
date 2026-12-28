import {assertPlaybackWindow,assertHistoryOnly} from './fixtures/verify-playback-window.mjs';
import {reserveFreshGoalAudio,markFreshGoalSpeechAttempt} from '../lib/audio/goal-fresh-admission.ts';
import {claimScopedAudioWrite} from '../lib/audio/scoped-write-claim.ts';
import {inspectScopedRetirement} from '../lib/audio/scoped-retirement.ts';
import {runScopedR2Retirement} from '../lib/audio/scoped-retirement-r2.ts';
import {freshGoalRecipe} from '../lib/audio/goal-fresh-versions.ts';
import {audioByteDigest} from '../lib/audio/content-receipt.ts';
import { lessonPackageV3 } from '../lib/contracts/lesson-package-v3.ts';
import { dispatchLinkedAssessment, recoverAssessmentHandoff } from '../lib/ai-jobs/assessment-recovery.ts';
import { engineAssessment } from './fixtures/lesson-engine.mjs';
import { buildRestoreSql } from '../lib/backup-contract.mjs';
import { createBackup } from '../lib/backup-store.ts';
import { completeLesson, recordListeningPlay, revealListening, saveDraft } from '../lib/lesson-v2/actions.ts';
import { skillEvidence } from '../lib/learner-model/recompute.ts';
import { processJob } from '../lib/ai/job.mjs';
import { solReceipt } from './fixtures/sol-receipt.mjs';
import { fixedGoalListenError, fixedGoalListenResult, fixedGoalListenUnavailable, germanFixedListenFocus, mandarinFixedListenFocus } from '../lib/ai-jobs/fixed-goal-listen.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { consumeOpenAi } from '../build/openai-queue.ts';
import { openAiLeaseClientId } from '../lib/ai-jobs/assessment-recovery.ts';
import { buildPlanContext } from '../lib/ai-jobs/context/plan.ts';
import { contextHash } from '../lib/ai-jobs/context/common.ts';
import { goalListenGuard, goalListenGuardCurrent, goalListenLessonAudio, issueGoalListen, readGoalListenProof, seedDefaultGoalListening, seedFixedGermanListening } from '../lib/ai-jobs/goal-listen.ts';
import { readGoalDailyPlan } from '../lib/ai-jobs/goal-receipt.ts';
import { leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { queuePreparedDaily } from '../lib/ai-jobs/queue.ts';
import { requestGoalDailyPlan } from '../lib/ai-jobs/request-daily-plan.ts';
import { applyPreparedDaily, applyResult } from '../lib/ai-jobs/result.ts';
import { goalListenAssetVoices } from '../lib/audio/goal-listen-assets.ts';
import { goalListenBank } from '../lib/audio/goal-listen-bank.ts';
import { goalListenCapability } from '../lib/audio/goal-listen-policy.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { playAudio } from '../lib/audio/playback.ts';
import { pcmWav } from '../lib/audio/wav.ts';
import { parseSubmission, submitLesson } from '../lib/evidence/submit.ts';
import { insertLessonV2, readLessonV2 } from '../lib/lesson-v2/store.ts';
import { createRequest, parseRequest, readRequest } from '../lib/requests/service.ts';
import { parseSubjectPatch } from '../lib/subjects/policy.ts';
import { updateSubject } from '../lib/subjects/service.ts';
import { profileSpeakingConfig } from '../lib/speaking/profile-access.ts';
import { readFileSync } from 'node:fs';
import { skillIdForKey } from '../lib/hash.ts';
import { memoryDb } from './d1-adapter.mjs';
import { day, learner, now, openingResult, otherLearner, seedHistorical, seedLibrarySource, writer } from './fixtures/unified-assignment.mjs';

const target = 'sub_05400000000000000072';
const skill = 'sk_listeningfixture';
const fixedPin = JSON.stringify({version:1,learnerId:learner,subjectId:target,skillId:skill,skillKey:'dialogue',updatedAt:'t'});
const midnight = new Date('2026-03-29T22:00:00Z');
const client = { id: openAiLeaseClientId, scopes: ['jobs:plan'], purposes: ['daily','request'], triggers: ['scheduled','on_demand'] };
const runner = { name: 'local-fixture', version: '1', model: 'fixture' };
const capabilities = ['lesson-v3', 'roadmap-v2', 'adaptive-plan', 'goal-assignment-v1', goalListenCapability];

async function fixture(t, { locale = 'de-DE', purpose = 'daily', prepared = false, mixed = false, fixed = false, durable = false, seeded = false, firstSkill = false, managed = false, fresh = false } = {}) {
  const db = memoryDb(fresh ? {through:'0112'} : managed ? {through:'0101'} : durable || seeded ? {through:'0055'} : {});
  t.after(() => db.sqlite.close());
  seedHistorical(db);
  // A default book keeps its existing, non-listening goal and curriculum.
  const goal = seeded ? 'Viết câu trả lời trong các tình huống quen thuộc' : (locale === 'de-DE' ? 'Luyện nghe tiếng Đức' : 'Luyện nghe tiếng Trung Quốc') +
    (mixed ? ' và viết câu trả lời trong các tình huống quen thuộc' : '');
  db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,'adult','t')").run(learner);
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,legacy_track,ai_enabled,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ luyện nghe thử','skill','active',?,?,1,?,'t','t')`).run(target, learner, goal, prepared || purpose === 'request' ? null : 'AI', learner);
  db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
    VALUES(?,?,?,'dialogue','Hiểu tình huống','active','user','t','t')`).run(skill, target, learner);

  const entry = goalListenBank.find(item => item.audio.lang === locale);
  const objects = new Map(), digests = {}, hashes = {};
  const insertAsset = db.sqlite.prepare(`INSERT INTO audio_assets(hash,r2_key,lang,rate,voices,bytes,duration_ms,created_job_id,created_at)
    VALUES(?,?,?,?,?,?,?,'synthetic-fixture','t')`);
  for (const [voice, duration] of [['f',200],['m',300]]) {
    const variant = await audioVariant(entry.audio, goalListenAssetVoices, voice);
    const key = 'audio/' + variant.hash + '.wav';
    const bytes = new Uint8Array(pcmWav([new Uint8Array(48 * duration).fill(voice === 'f' ? 1 : 2)]));
    objects.set(key, { key, size: bytes.length, bytes, etag: 'etag-' + voice, version: 'test-v1', httpMetadata: { contentType: 'audio/wav' } });
    hashes[voice] = variant.hash;
    digests[voice] = createHash('sha256').update(bytes).digest('hex');
    insertAsset.run(variant.hash,key,locale,entry.audio.rate,JSON.stringify(variant.voices),bytes.length,duration);
  }
  const reads = [];
  const bucket = {
    async head(key) {
      reads.push(['head',key]);
      return objects.get(key) ?? null;
    },
    async get(key, options) {
      reads.push(['get',key]);
      const object = objects.get(key);
      if (!object) return null;
      if (options?.onlyIf) assert.deepEqual(options.onlyIf,{ etagMatches: object.etag });
      const { offset, length } = options?.range ?? { offset: 0, length: object.size };
      return { ...object, body: new Blob([object.bytes.slice(offset,offset+length)]).stream(),
        arrayBuffer: async()=>object.bytes.slice(offset,offset+length).buffer };
    },
    async put() { assert.fail('Goal must make zero R2 writes'); },
  };
  const env = {
    ...writer, DB: db, UPLOADS: bucket, OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'synthetic-only',
    ...(managed && {LEARN_ENGINE_REV2_LISTEN_ENABLED:'true'}),
    OPENAI_GOAL_LISTEN_LEARNER_IDS: learner, OPENAI_GOAL_LISTEN_SUBJECT_IDS: target,
    GOAL_LISTEN_AUDIO_MANIFEST: JSON.stringify({ version: 1, entries: { [entry.id]: digests } }),
  };
  if (mixed) env.OPENAI_GOAL_LISTEN_BOOK_PINS = JSON.stringify({version:1,books:[{
    learnerId:learner,subjectId:target,locale,revision:0,goalHash:createHash('sha256').update(JSON.stringify(goal.normalize('NFC'))).digest('hex'),
  }]});
  if (fixed) {
    if (locale === 'de-DE') {
      if (!firstSkill) env.GOAL_GERMAN_BAKERY_SKILL_PIN = fixedPin;
      db.sqlite.prepare("UPDATE subjects SET learning_purpose='language',target_language='de-DE' WHERE id=?").run(target);
    } else env.GOAL_MANDARIN_CAFE_SKILL_PIN = fixedPin;
    // Intentional mixed curriculum: a generic adaptive shortlist excludes the
    // real listening skill because unrelated, earlier writing skills fill it.
    db.sqlite.prepare('UPDATE skills SET path_order=10 WHERE id=?').run(skill);
    const add = db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,path_order,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'active','user','t','t')`);
    for (let i=0;i<3;i++) add.run('sk_writingfixture'+i,target,learner,'writing-'+i,'Viết câu '+i,i);
  }
  let dailySkillId = skill;
  if (seeded) {
    db.sqlite.prepare("UPDATE subjects SET learning_purpose='language',target_language=? WHERE id=?").run(locale,target);
    dailySkillId = await skillIdForKey(target,'de-listening-comprehension');
  } else if (durable) {
    db.sqlite.prepare("UPDATE subjects SET learning_purpose='language',target_language=? WHERE id=?").run(locale,target);
    const dailySkill = db.sqlite.prepare('SELECT key,updated_at FROM skills WHERE id=?').get(dailySkillId);
    const epoch = db.sqlite.prepare("SELECT goal_listen_epoch AS epoch FROM subjects WHERE id=?").get(target).epoch;
    env.OPENAI_GOAL_LISTEN_DAILY_PINS = JSON.stringify({version:1,books:[{
      learnerId:learner,subjectId:target,locale,goalHash:createHash('sha256').update(JSON.stringify(goal.normalize('NFC'))).digest('hex'),
      basis:{epoch,skillId:dailySkillId,skillKey:dailySkill.key,skillUpdatedAt:dailySkill.updated_at},
    }]});
  }
  let id, refId, prior, failedRef, requestInput;
  if (prepared) {
    const lesson = openingResult({ subjects: [{ subjectId: target, goal, revision: 0, slot: { openPrimaryLessonId: null } }] },false).subjects[0].primaryLesson;
    lesson.kind='new'; delete lesson.gradingMode; lesson.items=lesson.items.slice(0,1); lesson.estMinutes=2;
    lesson.items[0].skills=[skill]; lesson.items[0].key={type:'text',accepted:['Freitag'],caseSensitive:false}; delete lesson.items[0].rubric;
    lesson.stages[1].itemIds=['i1']; lesson.targetSkills=[skill];
    prior = await insertLessonV2(db,{learnerId:learner,subjectId:target,day,lesson,now});
    await submitLesson(db,learner,prior,parseSubmission({
      clientSubmissionId:crypto.randomUUID(),draftRevision:0,answers:{i1:{answer:'Freitag'}},
    }),now);
    ({id} = await queuePreparedDaily(db,env,learner,prior,now));
  } else if (purpose === 'request') {
    if (fixed) {
      ({ id: failedRef } = await createRequest(db,env,learner,learner,parseRequest({
        subjectId: target, note: 'Bài nghe tiếng Trung đã gửi trước đó', mode: 'personal', clientRequestId: crypto.randomUUID(),
      }),now));
      db.sqlite.prepare("UPDATE ai_jobs SET status='failed',openai_calls=2 WHERE id=(SELECT job_id FROM learner_requests WHERE id=?)").run(failedRef);
    }
    requestInput = {
      subjectId: target, note: fixed ? (locale === 'de-DE' ? 'Bài nghe mẫu tiếng Đức' : 'Bài nghe mẫu tiếng Trung') : 'Tập hiểu câu hỏi trong một tình huống thường ngày.',
      mode: 'personal', clientRequestId: crypto.randomUUID(),
    };
    if (!firstSkill) {
      ({id: refId} = await createRequest(db,env,learner,learner,parseRequest(requestInput),now));
      ({job_id: id} = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(refId));
    }
  } else {
    ({id} = await requestGoalDailyPlan(db,env,learner,target,now));
  }
  const issue = (bindings = env) => readJob(db,id).then(job => issueGoalListen(db,job,bindings));
  const lease = async () => {
    const grant = await issue();
    assert.deepEqual(grant?.listen.byteDigests,digests);
    const [active] = await leaseJobs(db,client,{ kinds: ['plan'], jobId: id, max: 1, capabilities, runner },'test',now,env,{goalListenGrant: grant});
    assert.ok(active);
    const context = JSON.parse((await readJob(db,id)).context_snapshot);
    assert.deepEqual(context.goalAssignment.listen,grant.listen);
    assert.deepEqual(context.goalAssignment.listeningLanguages,[locale]);
    assert.equal(context.tts,undefined);
    const apply = (body, dry = true, bindings = env, caller = client) =>
      applyResult(db,caller,id,active.leaseToken,body,dry,now,undefined,bucket,[],{ goalListen: bindings, managedListeningIssuance:bindings.LEARN_ENGINE_REV2_LISTEN_ENABLED });
    return { context, apply, body: draft(context,entry,refId,prepared) };
  };
  return { db,id,env,entry,objects,hashes,reads,refId,prior,issue,lease,bucket,failedRef,dailySkillId,goal,requestInput };
}

function draft(context, entry, refId, prepared = false) {
  const targetSkill = context.goalAssignment.listen?.basis.daily?.skillId ?? skill;
  const result = openingResult(context,false);
  const subject = result.subjects[0], lesson = subject.primaryLesson;
  delete subject.openingSteps;
  subject.skillChanges = [];
  lesson.title = entry.audio.lang === 'de-DE' ? 'Beim Bäcker nachfragen' : '在咖啡馆点茶';
  lesson.kind = 'new';
  lesson.targetSkills = [targetSkill];
  const questions = entry.audio.lang === 'de-DE' ? [
    ['Wie viele Brötchen nimmt die Kundin?', 'Sie nimmt zwei.'],
    ['Wie fragt man nach einer anderen Brotsorte?', 'Haben Sie auch Roggenbrot?'],
    ['Was sagen Sie zur Begrüßung im Laden?', 'Guten Morgen.'],
    ['Wie bitten Sie um eine Tüte?', 'Eine Tüte bitte.'],
    ['Wie verabschieden Sie sich höflich?', 'Vielen Dank und auf Wiedersehen.'],
  ] : [
    ['客人想喝什么？', '客人想喝热茶。'],
    ['你会怎么问一杯茶多少钱？', '请问，一杯茶多少钱？'],
    ['如何礼貌地请服务员过来？', '您好，请过来一下。'],
    ['离开咖啡馆时，你会说什么？', '谢谢，再见！'],
    ['如果你还需要一杯水，你会怎么说？', '请给我一杯水。'],
  ];
  for (const [index,item] of lesson.items.entries()) {
    [item.prompt,item.solution] = questions[index];
    item.skills = [targetSkill];
    for (const criterion of item.rubric) criterion.skill = targetSkill;
  }
  const entries = result.goalAssignment.scenario.steps.flatMap(step => step.items);
  for (const mapping of entries) {
    mapping.skill = targetSkill;
    mapping.modality = context.goalAssignment.languageOpportunities?.includes('write') ? 'write' : 'domain';
    if (mapping.modality !== 'write') delete mapping.competency;
  }
  entries[0].modality = 'listen';
  delete entries[0].competency;
  lesson.items[0].audio = structuredClone(entry.audio);
  lesson.sheet.explanation = lesson.title;
  lesson.sheet.examples = [{ text: lesson.items[1].solution, correct: true }];
  result.goalAssignment.scenario.situation = lesson.title;
  result.goalAssignment.scenario.output = 'Trả lời các câu hỏi của tình huống.';
  if (refId) {
    lesson.kind = 'exploration';
    subject.primaryLesson = null;
    subject.action = 'no_action';
    result.explorations = [{ requestId: refId, subjectId: target, action: 'assign', lesson, reason: 'Hiểu hội thoại ngắn.' }];
  }
  if (prepared) {
    lesson.kind = 'review';
    lesson.sheet = null;
    lesson.stages = lesson.stages.filter(stage => stage.stage === 'independent');
  }
  if (context.adaptive?.roadmapTask === 'replan') {
    subject.openingSteps = Array.from({length:5}, (_,index) => ({
      title: 'Bước kế '+(index+1), objective: 'Thực hành '+(index+1), situation: lesson.title, skills: [targetSkill], requires: [], kind: 'new', band: 1,
    }));
  }
  return result;
}

const itemsOf = body => (body.subjects[0].primaryLesson ?? body.explorations[0].lesson).items;
const assert422 = (result, code) => {
  assert.equal(result.status,422,JSON.stringify(result));
  assert.ok(result.errors.some(issue => issue.code === code),JSON.stringify(result));
};

function assertReceipt(db, outcome, hashes, stimulusCount = 1) {
  const receipt = outcome.goalAssignment.delivery;
  assert.deepEqual(receipt.itemIds,['i1','i2','i3','i4','i5']);
  assert.deepEqual(receipt.audioRefs,stimulusCount ? [['i1',hashes.f,hashes.m]] : []);
  const rows = db.sqlite.prepare('SELECT item_id, stimulus, audio_hash_f, audio_hash_m, payload FROM lesson_items WHERE lesson_id=? ORDER BY rowid').all(receipt.lessonId);
  assert.deepEqual(rows.map(row => [row.item_id,row.stimulus,row.audio_hash_f,row.audio_hash_m]),
    receipt.itemIds.map((id,index) => index === 0 && stimulusCount ? [id,'audio',hashes.f,hashes.m] : [id,'text',null,null]));
  if (stimulusCount) assert.deepEqual(JSON.parse(rows[0].payload).audio.durationMs,300);
  return receipt.lessonId;
}

for (const [locale,purpose] of [['de-DE','daily'],['zh-CN','request']]) {
  test(`Goal ${purpose} saves a verified ${locale} pair with the original other items and a scoped playback reference`,async t => {
    const { db,id,lease,hashes,bucket,reads } = await fixture(t,{locale,purpose});
    const { apply,body } = await lease();
    const dry = await apply(body);
    assert.equal(dry.status,200,JSON.stringify(dry));
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE subject_id=?').get(target).n,0);
    const saved = await apply(body,false);
    assert.equal(saved.status,200,JSON.stringify(saved));
    const lesson = assertReceipt(db,saved.outcome,hashes);
    if (purpose === 'daily') assert.deepEqual((await readGoalDailyPlan(db,learner,target,day)).lessonIds,[lesson]);
    else assert.deepEqual(saved.outcome.extraLessonIds,[lesson]);
    assert.equal(db.sqlite.prepare('UPDATE ai_jobs SET speech_calls=speech_calls+1 WHERE id=?').run(id).changes,0);
    assert.equal(db.sqlite.prepare('SELECT openai_calls+speech_calls AS n FROM ai_jobs WHERE id=?').get(id).n,0);

    const range = new Request('https://example.test/api/audio/'+hashes.f,{headers:{Range:'bytes=0-43'}});
    const cached = new Request(range,{headers:{Range:'bytes=0-43','If-None-Match':'"'+hashes.f+'"'}});
    for (const request of [range,cached])
      await assert.rejects(playAudio(db,bucket,{id:otherLearner,role:'learner'},request,hashes.f),{status:404});
    const response = await playAudio(db,bucket,{id:learner,role:'learner'},range,hashes.f);
    assert.equal(response.status,206);
    assert.equal((await response.arrayBuffer()).byteLength,44);

    const beforeReplay = reads.length;
    assert.deepEqual(await apply(body,false,{}),{ ...saved,replayed:true });
    await assert.rejects(apply({ ...body,summary:'Kết quả khác' },false,{}),{status:409});
    await assert.rejects(apply(body,false,{}, { ...client,id:'external-runner' }),{status:404});
    assert.equal(reads.length,beforeReplay);
  });
}

test('bad raw placements and bank changes fail before storage; malformed, revoked and missing proofs fail closed',async t => {
  const { db,id,env,hashes,objects,reads,issue,lease } = await fixture(t);
  const { apply,body,context } = await lease();
  const priorReadCount = reads.length;
  for (const change of [
    draft => { itemsOf(draft)[0].audio.lines[0].text += ' '; },
    draft => { itemsOf(draft)[0].audio.rate = 0.9; },
    draft => { itemsOf(draft)[0].audio.maxPlays = 3; },
    draft => { itemsOf(draft)[0].audio.transcript = 'never'; },
    draft => { itemsOf(draft)[1].audio = itemsOf(draft)[0].audio; },
    draft => { itemsOf(draft)[0].activity = 'recall'; },
    draft => { draft.goalAssignment.scenario.recallItemId = 'i1'; },
    draft => { draft.goalAssignment.scenario.steps[0].items[0].competency = 'write'; },
    draft => { draft.goalAssignment.scenario.steps[0].items[0].id = 'i2'; },
    draft => { delete itemsOf(draft)[0].audio; },
    draft => { draft.subjects[0].reviewSet = draft.subjects[0].primaryLesson; draft.subjects[0].primaryLesson = null; },
  ]) {
    const candidate = structuredClone(body);
    change(candidate);
    assert422(await apply(candidate),'goal_audio');
  }
  const setSnapshot = db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=?, context_hash=? WHERE id=?');
  const malformed = structuredClone(context);
  malformed.goalAssignment.listen.unexpected = true;
  setSnapshot.run(JSON.stringify(malformed),context.contextHash,id);
  assert422(await apply(body),'goal_audio_missing');
  const tampered = structuredClone(context);
  tampered.goalAssignment.listen.byteDigests.f = '0'.repeat(64);
  setSnapshot.run(JSON.stringify(tampered),context.contextHash,id);
  assert422(await apply(body),'goal_audio_missing');
  assert.equal(reads.length,priorReadCount);
  // Even a well-formed snapshot with a recomputed hash cannot invent a byte pin.
  tampered.contextHash = await contextHash({...tampered,contextHash:undefined});
  setSnapshot.run(JSON.stringify(tampered),tampered.contextHash,id);
  assert422(await apply({...body,contextHash:tampered.contextHash}),'goal_audio_missing');
  setSnapshot.run(JSON.stringify(context),context.contextHash,id);

  assert422(await apply(body,true,{...env,OPENAI_GOAL_LISTEN_SUBJECT_IDS:target+'suffix'}),'goal_audio_missing');
  const missingKey = 'audio/'+hashes.m+'.wav';
  objects.delete(missingKey);
  assert.equal(await issue(),undefined);
  assert422(await apply(body),'goal_audio_missing');

  const text = structuredClone(body);
  delete itemsOf(text)[0].audio;
  text.goalAssignment.scenario.steps[0].items[0].modality = 'domain';
  const fallback = await apply(text,false,{});
  assert.equal(fallback.status,200,JSON.stringify(fallback));
  assertReceipt(db,fallback.outcome,hashes,0);
});

test('the verified reference cannot turn a text item sharing the ID into audio', () => {
  const { assets } = goalListenLessonAudio({ contract: 'lesson-package/3', items: [{ id: 'i1' }] },{
    itemId: 'i1', lessonPath: '/subjects/0/primaryLesson', locale:'de-DE',
    audio: { hashF:'f', hashM:'m', durationMs:300 },
  });
  assert.equal(assets.size,0);
});

test('prepared INSERT rechecks guardian state after a successful dry-run and fresh asset read', async t => {
  const { db,id,lease,prior } = await fixture(t,{prepared:true});
  const { apply,body } = await lease();
  const dry = await apply(body);
  assert.equal(dry.status,200,JSON.stringify(dry));
  const prepare = db.prepare.bind(db);
  let interrupted = false;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.includes('INSERT OR IGNORE INTO prepared_daily_plans')) return statement;
    const run = statement.run.bind(statement);
    statement.run = () => {
      interrupted = true;
      db.sqlite.prepare('INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,?)')
        .run(otherLearner,learner,otherLearner,'t');
      return run();
    };
    return statement;
  };
  assert422(await apply(body,false),'goal_audio_missing');
  assert.equal(interrupted,true);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(id).n,0);
  assert.deepEqual(db.sqlite.prepare('SELECT id FROM learning_lessons WHERE subject_id=?').all(target).map(row=>row.id),[prior]);
});

for (const state of ['available', 'missing', 'changed during claim']) {
  test(`prepared delivery ${state} preserves historical work and gates the final receipt`, async t => {
    const { db,id,env,lease,prior,hashes,objects,reads } = await fixture(t,{prepared:true});
    const { apply,body } = await lease();
    const previousWork = () => ({
      lesson: db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior),
      attempts: db.sqlite.prepare('SELECT * FROM attempts WHERE lesson_id=?').all(prior),
      grades: db.sqlite.prepare('SELECT g.* FROM grades g JOIN attempts a ON a.id=g.attempt_id WHERE a.lesson_id=?').all(prior),
    });
    const before = previousWork();
    const staged = await apply(body,false);
    assert.deepEqual(staged.outcome,{prepared:true},JSON.stringify(staged));
    assert.deepEqual(previousWork(),before);
    const atPrepare = reads.length;
    if (state === 'missing') objects.delete('audio/'+hashes.m+'.wav');
    if (state === 'changed during claim') {
      const batch = db.batch.bind(db);
      db.batch = statements => {
        if (statements.some(statement => statement.sql.includes('UPDATE ai_jobs SET apply_token=')))
          db.sqlite.prepare('UPDATE audio_assets SET duration_ms=duration_ms+1 WHERE hash=?').run(hashes.m);
        return batch(statements);
      };
    }
    const finish = await applyPreparedDaily(db,midnight,undefined,env.UPLOADS,[],{}, { goalListen: env });
    assert.deepEqual(finish,{failed:Number(state !== 'available')});
    assert.ok(reads.length > atPrepare,'final delivery must reread the assets');
    assert.deepEqual(previousWork(),before);
    const job = await readJob(db,id);
    const outcome = JSON.parse(job.outcome);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(id).n,0);
    if (state === 'available') {
      assert.equal(job.status,'succeeded');
      assertReceipt(db,outcome,hashes);
    } else {
      assert.equal(job.status,'failed');
      assert.equal(outcome.reason,'prepared_invalid');
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
    }
    assert.deepEqual(await apply(body,false,{}),{status:200,outcome,replayed:true});
  });
}

for (const variant of ['daily','mixed daily','durable daily','default German daily','request with null subject','mixed request','request with foreign subject']) {
  test(`built-in Queue checks Goal Listening scope for ${variant}`, async t => {
    const isRequest = variant.includes('request');
    const foreign = variant === 'request with foreign subject';
    const seeded = variant === 'default German daily';
    const durable = seeded || variant.startsWith('durable');
    const mixed = variant.startsWith('durable') || variant.startsWith('mixed');
    const { db,id,env,entry,hashes,reads,refId,issue,dailySkillId,goal } = await fixture(t, {
      mixed,durable:durable && !seeded,seeded,...(isRequest ? {locale:'zh-CN',purpose:'request'} : {}),
    });
    const curriculum = () => db.sqlite.prepare("SELECT * FROM skills WHERE id<>? ORDER BY id").all(dailySkillId);
    const before = curriculum();
    if (seeded) {
      // No owner action: before the Queue seeds the competency, the book has no listening.
      assert.equal(env.OPENAI_GOAL_LISTEN_DAILY_PINS, undefined);
      assert.equal(await issue(), undefined);
      assert.deepEqual(reads, []);
    }
    t.mock.timers.enable({apis:['Date'],now});
    db.setSqlClock(now);
    let ack = 0;
    const calls = [];
    await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>ack++,retry:()=>assert.fail('unexpected queue retry')}]},
      env,()=> 'Synthetic lesson prompt',async(url,request)=>{
        calls.push(new URL(url).pathname);
        assert.equal(new URL(url).pathname,'/v1/responses');
        const context = JSON.parse((await readJob(db,id)).context_snapshot);
        assert.equal(context.tts,undefined);
        assert.equal(context.goalAssignment.listen.entryId,entry.id);
        const modelInput = JSON.parse(request.body);
        assert.ok(JSON.stringify(modelInput).includes(entry.audio.lines[0].text));
        if (durable) {
          assert.equal(context.goalAssignment.listen.basis.daily.skillId,dailySkillId);
          assert.ok(context.subjects[0].skills.some(row => row.skillId === dailySkillId && row.status === 'active'));
          assert.ok(JSON.stringify(modelInput).includes(dailySkillId));
          assert.ok(!JSON.stringify(modelInput).includes('skillUpdatedAt'));
        }
        const result = draft(context,entry,refId);
        if (isRequest) result.explorations[0].subjectId = foreign ? 'sub_00000000000000000000' : null;
        return Response.json({...solReceipt,output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
      });
    const saved = await readJob(db,id);
    assert.ok(calls.length);
    assert.ok(calls.every(path => path === '/v1/responses'));
    assert.equal(ack,1);
    assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(id).speech_calls,0);
    if (foreign) {
      assert.equal(saved.status,'failed');
      assert.equal(reads.filter(([operation]) => operation === 'get').length,2);
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
      return;
    }
    assert.equal(saved.status,'succeeded',JSON.stringify(saved.outcome));
    assert.deepEqual(calls,['/v1/responses']);
    assert.equal(db.sqlite.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').get(id).openai_calls,1);
    assert.equal(reads.filter(([operation]) => operation === 'get').length,6);
    const lessonId = assertReceipt(db,JSON.parse(saved.outcome),hashes);
    if (durable) {
      const sealed=JSON.parse(saved.context_snapshot).goalAssignment.listen.basis;
      const live=db.sqlite.prepare('SELECT revision,goal_listen_epoch AS epoch FROM subjects WHERE id=?').get(target);
      assert.equal(live.revision,sealed.subjectRevision+1);
      assert.equal(live.epoch,sealed.daily.epoch);
    }
    if (seeded) {
      assert.deepEqual(curriculum(), before);
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills WHERE id=?').get(dailySkillId).n, 1);
      const currentGoal = db.sqlite.prepare('SELECT goal FROM subjects WHERE id=?').get(target).goal;
      assert.equal(currentGoal, goal);
      const item = db.sqlite.prepare("SELECT skill_ids,payload FROM lesson_items WHERE lesson_id=? AND item_id='i1'").get(lessonId);
      assert.deepEqual(JSON.parse(item.skill_ids), [dailySkillId]);
      assert.ok(JSON.parse(item.payload).rubric.every(criterion => criterion.skill === dailySkillId));
    }
    if (isRequest) assert.deepEqual(
      {...db.sqlite.prepare('SELECT subject_id, result_lesson_id FROM learner_requests WHERE id=?').get(refId)},
      {subject_id:target,result_lesson_id:lessonId},
    );
  });
}

test('request audio with a different request ID fails before R2 and cannot use a generic TTS lease', async t => {
  const { db,id,env,lease,reads,issue,refId } = await fixture(t,{locale:'zh-CN',purpose:'request'});
  const { apply,body,context } = await lease();
  const readCount = reads.length;
  const foreign = structuredClone(body);
  foreign.explorations[0].requestId = 'req_00000000000000000000';
  foreign.explorations[0].subjectId = null;
  assert422(await apply(foreign),'goal_audio');
  foreign.explorations[0].requestId = refId;
  const changeRequestTarget = db.sqlite.prepare('UPDATE learner_requests SET subject_id=? WHERE id=?');
  changeRequestTarget.run(null, refId);
  await assert.rejects(apply(foreign),{status:409});
  changeRequestTarget.run(target, refId);
  const nonPractice = structuredClone(context);
  nonPractice.explorations[0].kind = 'explore';
  nonPractice.contextHash = await contextHash({...nonPractice,contextHash:undefined});
  db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=?,context_hash=? WHERE id=?')
    .run(JSON.stringify(nonPractice),nonPractice.contextHash,id);
  assert422(await apply({...foreign,contextHash:nonPractice.contextHash}),'goal_audio');
  const noGrantContext = structuredClone(context);
  delete noGrantContext.goalAssignment.listen;
  noGrantContext.goalAssignment.listeningLanguages = [];
  noGrantContext.contextHash = await contextHash({...noGrantContext,contextHash:undefined});
  db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=?,context_hash=? WHERE id=?')
    .run(JSON.stringify(noGrantContext),noGrantContext.contextHash,id);
  assert422(await apply({...body,contextHash:noGrantContext.contextHash}),'goal_audio');
  assert.equal(await issue({ ...env,OPENAI_GOAL_LISTEN_LEARNER_IDS:learner+'suffix' }),undefined);
  assert.equal(reads.length,readCount);
});

test('final claim rechecks the stored notebook for an inherited Listening request target', async t => {
  const { db,id,lease,refId } = await fixture(t,{locale:'zh-CN',purpose:'request'});
  const { apply,body } = await lease();
  body.explorations[0].subjectId = null;
  const batch = db.batch.bind(db);
  let interrupted = false;
  db.batch = statements => {
    if (statements.some(statement => statement.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      interrupted = true;
      db.sqlite.prepare('UPDATE learner_requests SET subject_id=NULL WHERE id=?').run(refId);
    }
    return batch(statements);
  };
  assert422(await apply(body,false),'goal_audio_missing');
  assert.equal(interrupted,true);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

for (const state of ['prepared INSERT', 'final claim']) {
  test(`re-reads the same job after response loss from a committed ${state}`,async t => {
    const { db,id,lease,hashes } = await fixture(t,{prepared:state === 'prepared INSERT'});
    const { apply,body } = await lease();
    if (state === 'prepared INSERT') {
      const prepare = db.prepare.bind(db);
      db.prepare = sql => {
        const statement = prepare(sql);
        if (!sql.includes('INSERT OR IGNORE INTO prepared_daily_plans')) return statement;
        const run = statement.run.bind(statement);
        statement.run = async () => { await run(); throw new Error('D1 response lost'); };
        return statement;
      };
    } else {
      const batch = db.batch.bind(db);
      db.batch = async statements => {
        const results = await batch(statements);
        if (statements.some(statement => statement.sql.includes('UPDATE ai_jobs SET apply_token=')))
          throw new Error('D1 response lost');
        return results;
      };
    }
    const saved = await apply(body,false);
    assert.equal(saved.status,200,JSON.stringify(saved));
    assert.equal(saved.replayed,true);
    if (state === 'prepared INSERT') assert.deepEqual(saved.outcome,{prepared:true});
    else assertReceipt(db,saved.outcome,hashes);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM ai_jobs WHERE id=?').get(id).n,1);
  });
}

test('concurrent identical Goal audio submissions share the saved receipt',async t => {
  const { db,id,lease,hashes } = await fixture(t);
  const { apply,body } = await lease();
  const results = await Promise.all([apply(body,false),apply(body,false)]);
  assert.deepEqual(results.map(result => result.status),[200,200]);
  assert.deepEqual(results.map(result => result.replayed).sort(),[false,true]);
  assert.deepEqual(results[0].outcome,results[1].outcome);
  assertReceipt(db,results[0].outcome,hashes);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,1);
});

test('fixed Goal bank is unavailable to notebook-only and undecided sources before R2, but respects an exact supplemental request', async t => {
  const { db,id,refId,issue,reads } = await fixture(t,{locale:'zh-CN',purpose:'request'});
  const book = db.sqlite.prepare('UPDATE subjects SET source_scope=?,source_scope_review_pending=? WHERE id=?');
  const mode = db.sqlite.prepare("UPDATE learner_requests SET metadata=json_set(coalesce(metadata,'{}'),'$.sourceScope',?) WHERE id=?");
  assert.ok(await issue());
  book.run('notebook',0,target);
  const atIssue = reads.length;
  assert.equal(await issue(),undefined);
  assert.equal(reads.length,atIssue);
  mode.run('supplemental',refId);
  assert.ok((await issue())?.listen);
  book.run('supplemental',1,target);
  const unresolved = reads.length;
  assert.equal(await issue(),undefined);
  book.run('supplemental',0,target);
  mode.run('notebook',refId);
  assert.equal(await issue(),undefined);
  assert.equal(reads.length,unresolved);
  assert.equal((await readJob(db,id)).status,'queued');
});

test('a change to notebook-only within a prepared save makes the fixed audio atomic gate fail', async t => {
  const { db,id,lease,prior } = await fixture(t,{prepared:true});
  const { apply,body } = await lease();
  assert.equal((await apply(body)).status,200);
  const prepare = db.prepare.bind(db);
  let interrupted = false;
  db.prepare = sql => {
    const statement = prepare(sql);
    if (!sql.includes('INSERT OR IGNORE INTO prepared_daily_plans')) return statement;
    const run = statement.run.bind(statement);
    statement.run = () => {
      interrupted = true;
      db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target);
      return run();
    };
    return statement;
  };
  await assert.rejects(apply(body,false),error=>error.status===409);
  assert.equal(interrupted,true);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(id).n,0);
  assert.deepEqual(db.sqlite.prepare('SELECT id FROM learning_lessons WHERE subject_id=?').all(target).map(row=>row.id),[prior]);
});

test('a copied previously valid grant cannot put the fixed dialogue into a notebook-only lease', async t => {
  const { db,id,env,issue } = await fixture(t);
  const grant = await issue();
  assert.ok(grant);
  seedLibrarySource(db,target);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target);
  const [active] = await leaseJobs(db,client,{ kinds: ['plan'], jobId: id, max: 1,
    capabilities:[...capabilities,'source-scope-v1'], runner },'test',now,env,{goalListenGrant: grant});
  assert.ok(active);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  assert.equal(context.subjects[0].sourceScope,'notebook');
  assert.deepEqual(context.ownedSourceIds,['fixture-library-source']);
  assert.ok(!context.goalAssignment.listen);
  assert.deepEqual(context.goalAssignment.listeningLanguages,[]);
});

test('actual built-in notebook-only planner sends its owned source but never the fixed bank, even with working assets', async t => {
  const { db,id,env,entry,reads } = await fixture(t);
  seedLibrarySource(db,target);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target);
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  let checked=0;
  await consumeOpenAi({messages:[{body:{jobId:id},ack(){},retry(){}}]},
    env,()=> 'Synthetic lesson prompt',async(url,request)=>{
      checked++;
      assert.equal(new URL(url).pathname,'/v1/responses');
      const context=JSON.parse((await readJob(db,id)).context_snapshot);
      assert.equal(context.subjects[0].sourceScope,'notebook');
      assert.deepEqual(context.ownedSourceIds,['fixture-library-source']);
      assert.equal(context.goalAssignment.listen,undefined);
      assert.match(request.body,/Die Stadtbibliothek verschiebt den Termin/);
      assert.ok(!request.body.includes(entry.audio.lines[0].text));
      assert.ok(!request.body.includes(entry.id));
      // Exit after inspecting the exact outbound fake request. Do not write a lesson.
      return Response.json({error:{message:'fictional network fixture ended'}},{status:429});
    });
  assert.equal(checked,1);
  assert.deepEqual(reads,[]);
  assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(id).speech_calls,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE subject_id=?').get(target).n,0);
});

test('mixed Goal grant is denied before reading media with absent/mismatched bindings or notebook-only authority', async t => {
  const { db,id,env,issue,reads } = await fixture(t,{mixed:true});
  const config = JSON.parse(env.OPENAI_GOAL_LISTEN_BOOK_PINS);
  const revoked = { ...env, OPENAI_GOAL_LISTEN_BOOK_PINS: undefined };
  assert.equal(await issue(revoked),undefined);
  assert.equal(await issue({ ...env, OPENAI_GOAL_LISTEN_BOOK_PINS: JSON.stringify({ ...config, books: [
    { ...config.books[0], learnerId:otherLearner },
  ] }) }),undefined);
  const revise = db.sqlite.prepare('UPDATE subjects SET revision=? WHERE id=?');
  revise.run(1,target);
  assert.equal(await issue(),undefined);
  revise.run(0,target);
  const book = db.sqlite.prepare('UPDATE subjects SET source_scope=? WHERE id=?');
  book.run('notebook',target);
  assert.equal(await issue(),undefined);
  assert.deepEqual(reads,[]);
  book.run('supplemental',target);
  const grant = await issue();
  assert.ok(grant);
  const [active] = await leaseJobs(db,client,{ kinds: ['plan'], jobId: id, max: 1, capabilities, runner },
    'test',now,revoked,{goalListenGrant:grant});
  assert.ok(active);
  const context = JSON.parse((await readJob(db,id)).context_snapshot);
  assert.equal(context.goalAssignment.listen,undefined);
});

test('mixed Goal apply and final guard recheck the same current pin and database goal', async t => {
  const { db,id,env,lease,reads } = await fixture(t,{locale:'zh-CN',purpose:'request',mixed:true});
  const { apply,body } = await lease();
  const originalCount = reads.length;
  const revoked = { ...env, OPENAI_GOAL_LISTEN_BOOK_PINS: undefined };
  assert422(await apply(body,true,revoked),'goal_audio_missing');
  assert.equal(reads.length,originalCount);
  const job = await readJob(db,id);
  const { proof } = await readGoalListenProof(db,job,body,env);
  assert.ok(proof);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,env)),true);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,revoked)),false);
  db.sqlite.prepare("UPDATE subjects SET goal=goal || ' (changed)' WHERE id=?").run(target);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,env)),false);
  assert422(await apply(body,true),'goal_audio_missing');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

test('explicit Mandarin café request: built-in queue stores exact reviewed audio and rubric without a model call or changing prior work', async t => {
  const { db,id,env,hashes,refId,failedRef } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
  // A previous failed authoring attempt remains in_job but a new UUID can run.
  const readPrevious = () => ({ ...db.sqlite.prepare('SELECT * FROM learner_requests WHERE id=?').get(failedRef) });
  const previous = readPrevious();
  const prior = openingResult({subjects:[{subjectId:target,goal:'old',revision:0,slot:{openPrimaryLessonId:null}}]},false).subjects[0].primaryLesson;
  prior.targetSkills = [skill];
  prior.items.forEach(item => { item.skills=[skill]; item.rubric.forEach(criterion=>criterion.skill=skill); });
  const old = await insertLessonV2(db,{learnerId:learner,subjectId:target,day,lesson:prior,now});
  const readOld = () => ({...db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(old)});
  const oldBefore = readOld();
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  assert.deepEqual(await leaseJobs(db,{...client,id:'other-author'},
    {kinds:['plan'],jobId:id,max:1,capabilities,runner},'test',now,env),[]);
  let ack = 0;
  await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>ack++,retry:()=>assert.fail('fixed result should not retry')}]},
    env,()=>assert.fail('no author prompt'),()=>assert.fail('no OpenAI request'));
  const saved = await readJob(db,id);
  assert.equal(ack,1);
  assert.equal(saved.status,'succeeded',JSON.stringify(saved.outcome));
  const outcome = JSON.parse(saved.outcome);
  const [lessonId] = outcome.extraLessonIds;
  assert.deepEqual(outcome.goalAssignment.delivery.audioRefs,[['i1',hashes.f,hashes.m]]);
  const context = JSON.parse(saved.context_snapshot);
  assert.equal(context.explorations[0].focus,mandarinFixedListenFocus);
  assert.equal(context.explorations[0].fixedSkillId,skill);
  assert.ok(!context.adaptive.targetSkills.includes(skill),JSON.stringify(context.adaptive.targetSkills));
  assert.equal(db.sqlite.prepare('SELECT slot FROM learning_lessons WHERE id=?').get(lessonId).slot,'extra');
  assert.equal(db.sqlite.prepare('SELECT result_lesson_id FROM learner_requests WHERE id=?').get(refId).result_lesson_id,lessonId);
  const item = JSON.parse(db.sqlite.prepare('SELECT payload FROM lesson_items WHERE lesson_id=?').get(lessonId).payload);
  assert.match(item.solution,/trà nóng và uống tại quán/);
  assert.deepEqual(item.rubric.map(({points,skill:bound})=>[points,bound]),[[2,skill],[1,skill]]);
  assert.equal(saved.openai_calls + saved.speech_calls,0);
  assert.equal(previous.status,'in_job');
  assert.deepEqual(readPrevious(),previous);
  assert.deepEqual(readOld(),oldBefore);
});

test('explicit German bakery request saves one extra with two playable URLs and leaves prior lessons and the daily plan intact', async t => {
  const { db,id,env,entry,hashes,refId,bucket,requestInput } = await fixture(t,{purpose:'request',fixed:true,mixed:true});
  const prior = openingResult({subjects:[{subjectId:target,goal:'old',revision:0,slot:{openPrimaryLessonId:null}}]},false).subjects[0].primaryLesson;
  prior.targetSkills = [skill];
  prior.items.forEach(item => { item.skills=[skill]; item.rubric.forEach(criterion=>criterion.skill=skill); });
  const primaryId = await insertLessonV2(db,{learnerId:learner,subjectId:target,day,lesson:prior,now});
  const historyId = await insertLessonV2(db,{learnerId:learner,subjectId:target,day:'2026-03-28',lesson:{...prior,kind:'exploration'},now});
  db.sqlite.prepare("UPDATE learning_lessons SET draft=?,draft_revision=2 WHERE id=?").run(JSON.stringify({i1:{answer:'Nháp thử'}}),primaryId);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,assignment_protocol,
    created_at,updated_at,expires_at) VALUES('fixture-scheduled','plan','daily','scheduled',?,?,?,40,'queued','fixture-scheduled',1,?,?,'2099')`)
    .run(learner,target,day,now.toISOString(),now.toISOString());
  const priorRows = () => db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id IN (?,?) ORDER BY id').all(primaryId,historyId);
  const notebook = () => db.sqlite.prepare('SELECT * FROM subjects WHERE id=?').get(target);
  const schedule = () => db.sqlite.prepare("SELECT * FROM ai_jobs WHERE subject_id=? AND purpose='daily' ORDER BY id").all(target);
  const before = [priorRows(),notebook(),schedule()];
  t.mock.timers.enable({apis:['Date'],now});
  for (const [author, options] of [[{...client,id:'other-author'},{}],[client,{textOnly:true}]])
    assert.deepEqual(await leaseJobs(db,author,{kinds:['plan'],jobId:id,max:1,capabilities,runner,...options},'test',now,env),[]);
  const consume = async jobId => {
    let ack = 0;
    db.setSqlClock(now);
    try {
      await consumeOpenAi({messages:[{body:{jobId},ack:()=>ack++,retry:()=>assert.fail('fixed result should not retry')}]},
        env,()=>assert.fail('no author prompt'),()=>assert.fail('no OpenAI request'));
    } finally {
      db.setSqlClock(undefined);
    }
    assert.equal(ack,1);
  };
  await consume(id);
  const saved = await readJob(db,id);
  assert.equal(saved.status,'succeeded',JSON.stringify(saved.outcome));
  assert.equal(saved.openai_calls + saved.speech_calls,0);
  const outcome = JSON.parse(saved.outcome);
  const [lessonId] = outcome.extraLessonIds;
  assert.deepEqual(outcome.extraLessonIds,[lessonId]);
  assert.equal(outcome.goalAssignment.delivery.lessonId,lessonId);
  assert.deepEqual(outcome.goalAssignment.delivery.audioRefs,[['i1',hashes.f,hashes.m]]);
  const request = await readRequest(db,learner,refId);
  assert.equal(request.status,'done');
  assert.equal(request.resultLessonId,lessonId);
  const view = await readLessonV2(db,learner,lessonId,new Set(),true);
  assert.equal(view.slot,'extra');
  assert.equal(view.assignedDate,day);
  assert.deepEqual(view.assignment.steps.map(({id,itemIds})=>[id,itemIds]),[['listen',['i1']]]);
  const [item] = view.items;
  assert.equal(item.audio.lang,'de-DE');
  assert.equal(item.audio.lines,undefined);
  assert.deepEqual(item.audio.src,{f:'/api/audio/'+hashes.f+'?lesson='+lessonId,m:'/api/audio/'+hashes.m+'?lesson='+lessonId});
  const stored = JSON.parse(db.sqlite.prepare('SELECT payload FROM lesson_items WHERE lesson_id=?').get(lessonId).payload);
  assert.deepEqual(stored.audio.lines,entry.audio.lines);
  assert.deepEqual(stored.rubric.map(criterion=>criterion.skill),[skill,skill]);
  assert.match(stored.solution,/cả hai chiếc.*thanh toán bằng thẻ/);
  for (const [voice,path] of Object.entries(item.audio.src)) {
    const range = new Request('https://example.test'+path,{headers:{Range:'bytes=0-43'}});
    const playback = await playAudio(db,bucket,{id:learner,role:'learner'},range,hashes[voice]);
    assert.equal(playback.status,206);
    assert.equal((await playback.arrayBuffer()).byteLength,44);
    await assert.rejects(playAudio(db,bucket,{id:otherLearner,role:'learner'},range,hashes[voice]),{status:404});
  }

  const replay = await createRequest(db,env,learner,learner,parseRequest(requestInput),now);
  assert.equal(replay.id,refId);
  assert.equal(replay.resultLessonId,lessonId);
  const duplicate = await createRequest(db,env,learner,learner,parseRequest({...requestInput,clientRequestId:crypto.randomUUID()}),now);
  const duplicateJobId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(duplicate.id).job_id;
  await consume(duplicateJobId);
  const refused = await readRequest(db,learner,duplicate.id);
  assert.equal(refused.jobStatus,'failed');
  assert.equal(refused.resultLessonId,null);
  assert.equal(refused.responseNote,fixedGoalListenError(germanFixedListenFocus));
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE subject_id=?').get(target).n,3);
  assert.deepEqual([priorRows(),notebook(),schedule()],before);
});

const germanSeedPin = JSON.stringify({version:1,learnerId:learner,subjectId:target});
async function firstGermanFixture(t) {
  const f = await fixture(t,{purpose:'request',fixed:true,mixed:true,firstSkill:true,durable:true});
  f.env.GOAL_ASSIGNMENT_WRITER = JSON.stringify({fromDay:day,books:[{learnerId:learner,subjectId:target}]});
  return f;
}
const canonicalGermanKey = 'de-listening-comprehension';

async function consumeFixed(db, env, ...ids) {
  db.setSqlClock(now);
  let acks = 0;
  try {
    await Promise.all(ids.map(jobId => consumeOpenAi({
      messages:[{body:{jobId},ack:()=>acks++,retry:()=>assert.fail('fixed result should not retry')}],
    },env,()=>assert.fail('no author prompt'),()=>assert.fail('no provider fetch'))));
  } finally {
    db.setSqlClock(undefined);
  }
  assert.equal(acks,ids.length);
}

test('first German fixed request seeds one canonical competency and saves the extra with both voices', async t => {
  const { db,env,hashes,requestInput } = await firstGermanFixture(t);
  const prior = openingResult({subjects:[{subjectId:target,goal:'old',revision:0,slot:{openPrimaryLessonId:null}}]},false).subjects[0].primaryLesson;
  prior.targetSkills = [skill];
  prior.items.forEach(item => { item.skills=[skill]; item.rubric.forEach(criterion=>criterion.skill=skill); });
  const primaryId = await insertLessonV2(db,{learnerId:learner,subjectId:target,day,lesson:prior,now});
  await insertLessonV2(db,{learnerId:learner,subjectId:target,day:'2026-03-28',lesson:{...prior,kind:'exploration'},now});
  db.sqlite.prepare("UPDATE learning_lessons SET draft=?,draft_revision=2 WHERE id=?").run(JSON.stringify({i1:{answer:'Nháp thử'}}),primaryId);
  db.sqlite.prepare(`INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
    VALUES('fixture-step',?,?,1,'Viết câu','Soạn lời nhắn',?,1,'practising','user','t','t')`)
    .run(learner,target,JSON.stringify([skill]));
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,assignment_protocol,
    created_at,updated_at,expires_at) VALUES('fixture-scheduled','plan','daily','scheduled',?,?,?,40,'queued','fixture-scheduled',1,?,?,'2099')`)
    .run(learner,target,day,now.toISOString(),now.toISOString());
  const snapshot = () => [
    db.sqlite.prepare("SELECT * FROM learning_lessons WHERE origin_job_id IS NULL ORDER BY id").all(),
    db.sqlite.prepare("SELECT * FROM ai_jobs WHERE purpose='daily' ORDER BY id").all(),
    db.sqlite.prepare("SELECT * FROM skills WHERE key<>? ORDER BY id").all(canonicalGermanKey),
    ...['subjects','roadmap_steps','attempts','grades','skill_states','study_time','backup_events'].map(table =>
      db.sqlite.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()),
  ];
  const before = snapshot();
  const original = parseRequest(requestInput);
  await assert.rejects(createRequest(db,env,learner,learner,original,now),{status:409});
  env.GOAL_GERMAN_BAKERY_SEED_PIN = germanSeedPin;
  t.mock.timers.enable({apis:['Date'],now});
  const dispatched = [];
  env.AI_QUEUE = {async send({jobId}) {
    const linked = db.sqlite.prepare("SELECT id FROM learner_requests WHERE job_id=? AND status='in_job'").get(jobId);
    assert.ok(linked);
    dispatched.push(jobId);
  }};
  const [first,replay] = await Promise.all([
    createRequest(db,env,learner,learner,original,now),
    createRequest(db,env,learner,learner,original,now),
  ]);
  assert.equal(first.id,replay.id);
  assert.equal(dispatched.length,1);
  const [firstJob] = dispatched;
  await consumeFixed(db,env,firstJob);
  const saved = await readJob(db,firstJob);
  assert.equal(saved.status,'succeeded',JSON.stringify(saved.outcome));
  assert.equal(saved.openai_calls+saved.speech_calls,0);
  const duplicate = await createRequest(db,env,learner,learner,
    parseRequest({...requestInput,clientRequestId:crypto.randomUUID()}),now);
  await consumeFixed(db,env,dispatched[1]);
  const duplicateJob = await readJob(db,dispatched[1]);
  assert.equal(duplicateJob.status,'failed');
  assert.equal(duplicateJob.openai_calls+duplicateJob.speech_calls,0);
  const outcome = JSON.parse(saved.outcome);
  const [lessonId] = outcome.extraLessonIds;
  assert.ok(lessonId);
  assert.deepEqual(outcome.extraLessonIds,[lessonId]);
  assert.equal(outcome.goalAssignment.delivery.lessonId,lessonId);
  assert.deepEqual(outcome.goalAssignment.delivery.audioRefs,[['i1',hashes.f,hashes.m]]);
  const view = await readLessonV2(db,learner,lessonId,new Set(),true);
  assert.equal(view.slot,'extra');
  assert.deepEqual(view.items[0].audio.src,{f:'/api/audio/'+hashes.f+'?lesson='+lessonId,m:'/api/audio/'+hashes.m+'?lesson='+lessonId});
  const canonicalId = await skillIdForKey(target,canonicalGermanKey);
  assert.deepEqual(view.items[0].skills,[canonicalId]);
  assert.deepEqual(db.sqlite.prepare("SELECT id,status FROM skills WHERE key=?").all(canonicalGermanKey)
    .map(row=>[row.id,row.status]),[[canonicalId,'active']]);
  assert.equal((await readRequest(db,learner,saved.ref_id)).resultLessonId,lessonId);
  assert.equal((await readRequest(db,learner,duplicate.id)).resultLessonId,null);
  delete env.GOAL_GERMAN_BAKERY_SEED_PIN;
  await consumeFixed(db,env,saved.id);
  assert.equal((await createRequest(db,env,learner,learner,original,now)).resultLessonId,lessonId);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(firstJob).n,1);
  assert.deepEqual(snapshot(),before);
});

test('two first German fixed jobs racing save one canonical skill and one extra', async t => {
  const {db,env,requestInput} = await firstGermanFixture(t);
  env.GOAL_GERMAN_BAKERY_SEED_PIN = germanSeedPin;
  const requests = await Promise.all([requestInput,{...requestInput,clientRequestId:crypto.randomUUID()}].map(input =>
    createRequest(db,env,learner,learner,parseRequest(input),now)));
  const ids = requests.map(request => db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(request.id).job_id);
  t.mock.timers.enable({apis:['Date'],now});
  await consumeFixed(db,env,...ids);
  const jobs = await Promise.all(ids.map(id=>readJob(db,id)));
  assert.deepEqual(jobs.map(job=>job.status).sort(),['failed','succeeded']);
  assert.deepEqual(jobs.map(job=>job.openai_calls+job.speech_calls),[0,0]);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM skills WHERE key=?').get(canonicalGermanKey).n,1);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=? AND slot='extra'").get(target).n,1);
});

for (const [label, change] of [
  ['wrong owner pin', ({env})=>env.GOAL_GERMAN_BAKERY_SEED_PIN=JSON.stringify({...JSON.parse(germanSeedPin),learnerId:otherLearner})],
  ['ambiguous pin', ({env})=>env.GOAL_GERMAN_BAKERY_SEED_PIN=germanSeedPin.replace(/}$/,',"version":1}')],
  ['stale existing-skill pin', ({env})=>env.GOAL_GERMAN_BAKERY_SKILL_PIN='{}'],
  ['absent request writer', ({env})=>delete env.GOAL_ASSIGNMENT_WRITER],
  ['strict source request', ({requestInput})=>requestInput.sourceScope='notebook'],
]) {
  test('German first-skill request rejects '+label,async t=>{
    const f = await firstGermanFixture(t);
    f.env.GOAL_GERMAN_BAKERY_SEED_PIN = germanSeedPin;
    change(f);
    await assert.rejects(createRequest(f.db,f.env,learner,learner,parseRequest(f.requestInput),now),{status:409});
    assert.equal(f.db.sqlite.prepare('SELECT id FROM skills WHERE key=?').get(canonicalGermanKey),undefined);
  });
}

for (const [label, change] of [
  ['revoked permission', ({env})=>delete env.GOAL_GERMAN_BAKERY_SEED_PIN],
  ['a revoked exact audio allowlist', ({env})=>delete env.OPENAI_GOAL_LISTEN_SUBJECT_IDS],
  ['daily-only audio authority', ({env})=>delete env.OPENAI_GOAL_LISTEN_BOOK_PINS],
  ['the wrong declared locale', ({db})=>db.sqlite.prepare("UPDATE subjects SET target_language='zh-CN' WHERE id=?").run(target)],
  ['a protected profile', ({db})=>db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner)],
  ['missing approved audio', ({objects,hashes})=>objects.delete('audio/'+hashes.m+'.wav')],
  ['a historical canonical key', ({db})=>db.sqlite.prepare("UPDATE skills SET key=?,status='retired' WHERE id=?").run(canonicalGermanKey,skill)],
]) {
  test('German first-skill worker fails closed with '+label,async t=>{
    const f = await firstGermanFixture(t);
    const {db,env,requestInput} = f;
    env.GOAL_GERMAN_BAKERY_SEED_PIN = germanSeedPin;
    const req = await createRequest(db,env,learner,learner,parseRequest(requestInput),now);
    const {job_id:id} = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(req.id);
    change(f);
    t.mock.timers.enable({apis:['Date'],now});
    await consumeFixed(db,env,id);
    const job = await readJob(db,id);
    assert.equal(job.status,'failed');
    assert.equal(job.openai_calls+job.speech_calls,0);
    assert.equal(db.sqlite.prepare("SELECT id FROM skills WHERE key=? AND status='active'").get(canonicalGermanKey),undefined);
    assert.equal((await readRequest(db,learner,req.id)).resultLessonId,null);
  });
}

test('a seeded German extra cannot save after seed authority or the canonical row changes',async t=>{
  const {db,env,bucket,requestInput} = await firstGermanFixture(t);
  env.GOAL_GERMAN_BAKERY_SEED_PIN = germanSeedPin;
  const req = await createRequest(db,env,learner,learner,parseRequest(requestInput),now);
  const {job_id:id} = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(req.id);
  const job = await readJob(db,id);
  const grant = await issueGoalListen(db,job,env);
  await seedFixedGermanListening(db,job,env,grant,now);
  const [active] = await leaseJobs(db,client,{kinds:['plan'],jobId:id,max:1,capabilities,runner},'test',now,env,{goalListenGrant:grant});
  const body = fixedGoalListenResult(JSON.parse((await readJob(db,id)).context_snapshot));
  assert.ok(body);
  const apply = (bindings, dry) => applyResult(db,client,id,active.leaseToken,body,dry,now,undefined,bucket,[],{goalListen:bindings});
  assert.equal((await apply(env,true)).status,200);
  assert422(await apply({...env,GOAL_GERMAN_BAKERY_SEED_PIN:undefined},true),'goal_audio_missing');
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    if (statements.some(statement=>statement.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      db.sqlite.prepare("UPDATE skills SET status='retired' WHERE key=?").run(canonicalGermanKey);
    }
    return batch(statements);
  };
  assert422(await apply(env,false),'goal_audio_missing');
  assert.equal((await readRequest(db,learner,req.id)).resultLessonId,null);
});

test('German fixed opt-in requires current German locale and supplemental scope', async t => {
  const { db,env,requestInput } = await fixture(t,{purpose:'request',fixed:true,mixed:true});
  const submit = (updates = {}, bindings = env) => createRequest(db,bindings,learner,learner,
    parseRequest({...requestInput,clientRequestId:crypto.randomUUID(),...updates}),now);
  const count = () => db.sqlite.prepare('SELECT count(*) n FROM learner_requests WHERE subject_id=?').get(target).n;
  const before = count();
  assert.equal(parseRequest(requestInput).adaptive.focus,germanFixedListenFocus);
  assert.equal(parseRequest({...requestInput,note:'Bài nghe mẫu tiếng Đức hôm nay'}).adaptive.focus,undefined);
  assert.throws(()=>parseRequest({...requestInput,focus:germanFixedListenFocus}),{status:400});
  await assert.rejects(submit({}, {...env,GOAL_GERMAN_BAKERY_SKILL_PIN:undefined}),{status:409});
  await assert.rejects(submit({sourceScope:'notebook'}),{status:409});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target);
  await assert.rejects(submit(),{status:409});
  db.sqlite.prepare("UPDATE subjects SET source_scope='supplemental',target_language='zh-CN' WHERE id=?").run(target);
  await assert.rejects(submit(),{status:409});
  assert.equal(count(),before);
  const ordinary = await submit({note:'Bài nghe mẫu tiếng Đức hôm nay'});
  const metadata = db.sqlite.prepare('SELECT metadata FROM learner_requests WHERE id=?').get(ordinary.id).metadata;
  assert.equal(JSON.parse(metadata).focus,undefined);
});

for (const missing of ['audio variant','mixed-goal authorization']) {
  test('German fixed request fails without '+missing+' and makes zero provider calls', async t => {
    const { db,id,env,refId,objects,hashes } = await fixture(t,{purpose:'request',fixed:true,mixed:true});
    if (missing === 'audio variant') objects.delete('audio/'+hashes.m+'.wav');
    else delete env.OPENAI_GOAL_LISTEN_BOOK_PINS;
    t.mock.timers.enable({apis:['Date'],now});
    db.setSqlClock(now);
    await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>{},retry:()=>assert.fail('fixed result should not retry')}]},
      env,()=>assert.fail('no author prompt'),()=>assert.fail('no OpenAI request'));
    const job = await readJob(db,id);
    assert.equal(job.status,'failed');
    assert.equal(job.openai_calls + job.speech_calls,0);
    assert.equal((await readRequest(db,learner,refId)).resultLessonId,null);
  });
}

test('only one German fixed duplicate saves when two validated jobs race for the same notebook', async t => {
  const { db,id,env,requestInput,bucket,lease } = await fixture(t,{purpose:'request',fixed:true,mixed:true});
  const second = await createRequest(db,env,learner,learner,
    parseRequest({...requestInput,clientRequestId:crypto.randomUUID()}),now);
  const secondId = db.sqlite.prepare('SELECT job_id FROM learner_requests WHERE id=?').get(second.id).job_id;
  const { context,apply } = await lease();
  const grant = await issueGoalListen(db,await readJob(db,secondId),env);
  const [active] = await leaseJobs(db,client,{kinds:['plan'],jobId:secondId,max:1,capabilities,runner},'test',now,env,{goalListenGrant:grant});
  const secondContext = JSON.parse((await readJob(db,secondId)).context_snapshot);
  const firstResult = fixedGoalListenResult(context);
  const secondResult = fixedGoalListenResult(secondContext);
  assert.ok(firstResult);
  assert.ok(secondResult);
  const batch = db.batch.bind(db);
  let winner;
  db.batch = async statements => {
    if (!winner && statements.some(s=>s.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      db.batch = batch;
      winner = await applyResult(db,client,secondId,active.leaseToken,secondResult,false,now,undefined,bucket,[],{goalListen:env});
    }
    return batch(statements);
  };
  assert422(await apply(firstResult,false),'goal_audio_missing');
  assert.equal(winner?.status,200);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM learning_lessons WHERE subject_id=? AND slot='extra'").get(target).n,1);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

test('explicit Mandarin café request blocks text-only, decline and a changed rubric at dry and real apply', async t => {
  const { db,id,lease } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
  const { context,apply } = await lease();
  const exact = fixedGoalListenResult(context);
  assert.ok(exact);
  const changes = [
    draft => { delete draft.explorations[0].lesson.items[0].audio; draft.goalAssignment.scenario.steps[0].items[0].modality='domain'; },
    draft => { draft.explorations[0].lesson=null; draft.explorations[0].action='decline'; draft.goalAssignment.scenario=null; },
    draft => { draft.explorations[0].lesson.items[0].rubric[0].criterion='Viết đúng ngữ pháp'; },
  ];
  for (const [index,change] of changes.entries()) {
    const draft = structuredClone(exact);
    change(draft);
    assert422(await apply(draft),'goal_listen_required');
    if (index === 0) assert422(await apply(draft,false),'goal_listen_required');
  }
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
  assert.equal((await apply(exact,false)).status,200);
});

test('explicit Mandarin café request fails visibly without the audio pair and makes zero provider calls', async t => {
  const { db,id,env,objects,hashes,refId } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
  objects.delete('audio/'+hashes.m+'.wav');
  t.mock.timers.enable({apis:['Date'],now});
  db.setSqlClock(now);
  let ack=0;
  await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>ack++,retry:()=>assert.fail('fixed result should not retry')}]},
    env,()=>assert.fail('no author prompt'),()=>assert.fail('no OpenAI request'));
  assert.equal(ack,1);
  const job = await readJob(db,id);
  assert.equal(job.status,'failed');
  assert.equal(job.error,fixedGoalListenUnavailable);
  const request = await readRequest(db,learner,refId);
  assert.equal(request.responseNote,fixedGoalListenUnavailable);
  assert.equal(request.resultLessonId,null);
  assert.equal(job.openai_calls + job.speech_calls,0);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

test('fixed Mandarin intent requires the exact fresh opt-in and does not override notebook source or writer scope', async t => {
  const { db,env,refId } = await fixture(t,{locale:'zh-CN',purpose:'request'});
  const request = db.sqlite.prepare('SELECT metadata FROM learner_requests WHERE id=?').get(refId);
  assert.equal(JSON.parse(request.metadata).focus,undefined);
  const input = {
    subjectId: target, note: 'Bài nghe mẫu tiếng Trung', mode: 'personal',clientRequestId:crypto.randomUUID(),
  };
  assert.equal(parseRequest(input).adaptive.focus,mandarinFixedListenFocus);
  assert.equal(parseRequest({...input,note:input.note+' hôm nay'}).adaptive.focus,undefined);
  const count = () => db.sqlite.prepare('SELECT count(*) n FROM learner_requests WHERE subject_id=?').get(target).n;
  const before = count();
  await assert.rejects(createRequest(db,env,learner,learner,parseRequest(input),now),{status:409});
  env.GOAL_MANDARIN_CAFE_SKILL_PIN = fixedPin;
  await assert.rejects(createRequest(db,{...env,GOAL_ASSIGNMENT_WRITER:undefined},learner,learner,parseRequest(input),now),{status:409});
  await assert.rejects(createRequest(db,env,learner,learner,parseRequest({...input,sourceScope:'notebook'}),now),{status:409});
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target);
  await assert.rejects(createRequest(db,env,learner,learner,parseRequest(input),now),{status:409});
  assert.equal(count(),before);
});

for (const state of ['removed','ambiguous','wrong owner','retired']) {
  test('fixed Mandarin skill is unavailable before the first provider call with a '+state+' pin', async t => {
    const { db,id,env,refId } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
    const pin = JSON.parse(env.GOAL_MANDARIN_CAFE_SKILL_PIN);
    if (state==='removed') delete env.GOAL_MANDARIN_CAFE_SKILL_PIN;
    if (state==='ambiguous') env.GOAL_MANDARIN_CAFE_SKILL_PIN = fixedPin.replace(/}$/, ',"skillId":"sk_otherfixture"}');
    if (state==='wrong owner') env.GOAL_MANDARIN_CAFE_SKILL_PIN = JSON.stringify({...pin,learnerId:otherLearner});
    if (state==='retired') db.sqlite.prepare("UPDATE skills SET status='retired' WHERE id=?").run(skill);
    t.mock.timers.enable({apis:['Date'],now});
    db.setSqlClock(now);
    let ack=0;
    await consumeOpenAi({messages:[{body:{jobId:id},ack:()=>ack++,retry:()=>assert.fail('fixed result should not retry')}]},
      env,()=>assert.fail('no author prompt'),()=>assert.fail('no OpenAI request'));
    assert.equal(ack,1);
    const job=await readJob(db,id);
    assert.equal(job.status,'failed');
    assert.equal(job.openai_calls + job.speech_calls,0);
    assert.equal((await readRequest(db,learner,refId)).resultLessonId,null);
  });
}

test('fixed Mandarin pin cannot bind a changed row even if reapproved after leasing', async t => {
  const { db,id,env,lease } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
  const { context,apply } = await lease();
  const result=fixedGoalListenResult(context);
  assert.ok(result);
  assert.equal((await apply(result,true)).status,200);
  db.sqlite.prepare("UPDATE skills SET updated_at='changed' WHERE id=?").run(skill);
  env.GOAL_MANDARIN_CAFE_SKILL_PIN=JSON.stringify({...JSON.parse(fixedPin),updatedAt:'changed'});
  assert422(await apply(result,false),'goal_audio_missing');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

test('fixed Mandarin atomic save rejects retirement after dry validation', async t => {
  const { db,id,lease } = await fixture(t,{locale:'zh-CN',purpose:'request',fixed:true,mixed:true});
  const { context,apply } = await lease();
  const result=fixedGoalListenResult(context);
  assert.ok(result);
  assert.equal((await apply(result,true)).status,200);
  const batch=db.batch.bind(db);
  let interrupted=false;
  db.batch=statements=>{
    if (statements.some(statement=>statement.sql.includes('UPDATE ai_jobs SET apply_token='))) {
      interrupted=true;
      db.sqlite.prepare("UPDATE skills SET status='retired' WHERE id=?").run(skill);
    }
    return batch(statements);
  };
  assert422(await apply(result,false),'goal_audio_missing');
  assert.equal(interrupted,true);
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});

test('durable daily grant survives benign revision progress before lease, never after lease',async t=>{
  const {db,id,lease,issue,env}=await fixture(t,{mixed:true,durable:true});
  const initial=await issue();
  assert.ok(initial?.listen.basis.daily);
  const progress=db.sqlite.prepare("UPDATE subjects SET revision=revision+1,progress_summary='Routine',updated_at='later',status=status WHERE id=?");
  progress.run(target);
  const afterProgress=await issue();
  assert.equal(afterProgress.listen.basis.subjectRevision,initial.listen.basis.subjectRevision+1);
  assert.deepEqual(afterProgress.listen.basis.daily,initial.listen.basis.daily);
  const {apply,body}=await lease();
  const job=await readJob(db,id);
  assert.equal(await issueGoalListen(db,{...job,dedupe_key:job.dedupe_key+':r1'},env),undefined);
  const {proof}=await readGoalListenProof(db,job,body,env);
  assert.ok(proof);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,env)),true);
  progress.run(target);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,env)),false,'in-flight lease remains CAS pinned');
  await assert.rejects(apply(body,true),error=>error.status===409);
});

test('daily override revokes on changed policy/locale/goal even if restored, and refuses a different skill',async t=>{
  for (const change of [
    ["UPDATE subjects SET source_scope='notebook' WHERE id=?","UPDATE subjects SET source_scope='supplemental' WHERE id=?"],
    ["UPDATE subjects SET target_language='en-US' WHERE id=?","UPDATE subjects SET target_language='de-DE' WHERE id=?"],
    ["UPDATE subjects SET goal=goal||'!' WHERE id=?","UPDATE subjects SET goal=substr(goal,1,length(goal)-1) WHERE id=?"],
  ]) {
    const {db,issue,reads}=await fixture(t,{mixed:true,durable:true});
    const before=reads.length;
    for (const sql of change) db.sqlite.prepare(sql).run(target);
    assert.equal(await issue(),undefined);
    assert.equal(reads.length,before);
  }
  const {db,id,lease,env,issue,reads}=await fixture(t,{mixed:true,durable:true});
  const {apply,body}=await lease();
  const foreign=structuredClone(body);
  foreign.subjects[0].primaryLesson.items[0].skills=['sk_otherpending'];
  assert422(await apply(foreign,true),'goal_audio');
  const job=await readJob(db,id);
  const {proof}=await readGoalListenProof(db,job,body,env);
  assert.ok(proof);
  const before=reads.length;
  db.sqlite.prepare("UPDATE skills SET name='Temporarily reclassified' WHERE id=?").run(skill);
  db.sqlite.prepare("UPDATE skills SET name='Hiểu tình huống' WHERE id=?").run(skill);
  assert.equal(await issue(),undefined,'semantic skill-edit replay must not restore authority');
  db.sqlite.prepare("UPDATE skills SET updated_at='changed' WHERE id=?").run(skill);
  assert.equal(await issue(),undefined);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,env)),false);
  assert422(await apply(body,true),'goal_audio_missing');
  assert.equal(reads.length,before);
});

test('a later daily grant cannot upgrade a pre-existing lease lacking that exact authority',async t=>{
  const {db,id,lease,env}=await fixture(t,{mixed:false,durable:true});
  const candidate=env.OPENAI_GOAL_LISTEN_DAILY_PINS;
  delete env.OPENAI_GOAL_LISTEN_DAILY_PINS;
  const {apply,body,context}=await lease();
  assert.equal(context.goalAssignment.listen.basis.daily,undefined);
  assert422(await apply(body,true,{...env,OPENAI_GOAL_LISTEN_DAILY_PINS:candidate}),'goal_audio_missing');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
});


test('durable daily save cannot retire/rewrite its approved skill or grade another skill in the same result',async t=>{
  const other='sk_secondfixture';
  for (const change of [
    result=>{result.subjects[0].skillChanges=[{op:'retire',skillId:skill,reason:'Fictional reason'}];},
    result=>{result.subjects[0].skillChanges=[{op:'update',skillId:skill,name:'Fictional replacement'}];},
    result=>{result.subjects[0].primaryLesson.items[0].rubric[0].skill=other;},
    null,
  ]) {
    const {db,id,lease,reads}=await fixture(t,{mixed:true,durable:true});
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES(?,?,?,'other-skill','Kỹ năng khác','active','user','t','t')`).run(other,target,learner);
    const {apply,body}=await lease();
    if (!change) {
      assert.equal((await apply(body,false)).status,200);
      continue;
    }
    const baselineReads=reads.length;
    change(body);
    assert422(await apply(body,false),'goal_audio');
    assert.equal(reads.length,baselineReads);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n,0);
    assert.deepEqual({...db.sqlite.prepare('SELECT status,name FROM skills WHERE id=?').get(skill)},
      {status:'active',name:'Hiểu tình huống'});
  }
});

test('moving an existing guardian on and off the learner never restores a durable daily grant',async t=>{
  const {db,issue,reads}=await fixture(t,{mixed:true,durable:true});
  // User fixture labels only; exercise the UPDATE path, not link creation/deletion.
  db.sqlite.prepare('INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,?)')
    .run('u_guardianfixture',otherLearner,learner,'t');
  assert.ok(await issue());
  const before=reads.length;
  const move=db.sqlite.prepare('UPDATE guardians SET learner_id=? WHERE guardian_id=?');
  move.run(learner,'u_guardianfixture');
  assert.equal(await issue(),undefined);
  move.run(otherLearner,'u_guardianfixture');
  assert.equal(await issue(),undefined);
  assert.equal(reads.length,before);
});

test('daily overrides share the legacy two-book exception limit at issue and save', async t=>{
  const {db,id,lease,env,issue,reads}=await fixture(t,{mixed:true,durable:true});
  const base=JSON.parse(env.OPENAI_GOAL_LISTEN_BOOK_PINS);
  const [book]=base.books;
  const second={...book,subjectId:'sub_secondfixture'};
  const third={...book,subjectId:'sub_thirdfixture'};
  const config=(...books)=>JSON.stringify({version:1,books});
  // A duplicated registration for the same book consumes only one slot.
  env.OPENAI_GOAL_LISTEN_BOOK_PINS=config(book,second);
  const {apply,body}=await lease();
  const job=await readJob(db,id);
  const {proof}=await readGoalListenProof(db,job,body,env);
  assert.ok(proof);
  const overflow={...env,OPENAI_GOAL_LISTEN_BOOK_PINS:config(second,third)};
  const baselineReads=reads.length;
  assert.equal(await issue(overflow),undefined);
  assert.equal(await goalListenGuardCurrent(db,job,goalListenGuard(job,proof,overflow)),false);
  assert422(await apply(body,true,overflow),'goal_audio_missing');
  assert.equal(reads.length,baselineReads);
  assert.equal((await apply(body,false)).status,200);

  const request = await fixture(t,{purpose:'request',mixed:true,durable:true});
  const daily=JSON.parse(request.env.OPENAI_GOAL_LISTEN_DAILY_PINS).books[0];
  request.env.OPENAI_GOAL_LISTEN_DAILY_PINS=config({...daily,subjectId:third.subjectId});
  request.env.OPENAI_GOAL_LISTEN_BOOK_PINS=config(book,second);
  // Legacy requests deliberately remain outside the dedicated daily resolver.
  assert.ok(await request.issue());

  const strict = await fixture(t);
  strict.env.OPENAI_GOAL_LISTEN_BOOK_PINS=config(second,third);
  strict.env.OPENAI_GOAL_LISTEN_DAILY_PINS=config({...daily,subjectId:'sub_other_nonbound'});
  assert.ok(await strict.issue(),'strict non-pinned books are not mixed-goal exceptions');
});

const seededKey = 'de-listening-comprehension';
const epochOf = db => db.sqlite.prepare('SELECT goal_listen_epoch AS epoch FROM subjects WHERE id=?').get(target).epoch;
const seededCount = db => db.sqlite.prepare('SELECT count(*) n FROM skills WHERE key=?').get(seededKey).n;

test('default German listening needs both exact allowlists and a queued job; protected, unsupported or explicit books are never seeded', async t => {
  const stalePin = JSON.stringify({version:1,books:[{learnerId:learner,subjectId:target,locale:'de-DE',revision:9,goalHash:'0'.repeat(64)}]});
  for (const [label, prepare, expected, legacyGrant = false] of [
    ['no learner allowlist', ({env}) => { delete env.OPENAI_GOAL_LISTEN_LEARNER_IDS; }, 'not_authorized'],
    ['another subject allowlisted', ({env}) => { env.OPENAI_GOAL_LISTEN_SUBJECT_IDS = 'sub_05400000000000000001'; }, 'not_authorized'],
    ['OpenAI off', ({env}) => { env.OPENAI_ENABLED = 'false'; }, 'not_authorized'],
    ['no private audio bucket', ({env}) => { delete env.UPLOADS; }, 'not_authorized'],
    ['explicit mixed pin, even stale', ({env}) => { env.OPENAI_GOAL_LISTEN_BOOK_PINS = stalePin; }, 'not_authorized'],
    ['malformed daily pins', ({env}) => { env.OPENAI_GOAL_LISTEN_DAILY_PINS = '{'; }, 'not_authorized'],
    ['job already leased', ({db,id}) => db.sqlite.prepare(`UPDATE ai_jobs SET status='leased',runner='{"goalAssignmentProtocol":1}' WHERE id=?`).run(id), 'not_authorized'],
    ['plain listening goal keeps its old path', ({db}) => db.sqlite.prepare("UPDATE subjects SET goal='Luyện nghe tiếng Đức' WHERE id=?").run(target), 'not_authorized', true],
    ['no reviewed bank audio configured', ({env}) => { delete env.GOAL_LISTEN_AUDIO_MANIFEST; }, 'unsupported'],
    ['Mandarin notebook', ({db}) => db.sqlite.prepare("UPDATE subjects SET target_language='zh-CN' WHERE id=?").run(target), 'unsupported'],
    ['English notebook', ({db}) => db.sqlite.prepare("UPDATE subjects SET target_language='en-US' WHERE id=?").run(target), 'unsupported'],
    ['child profile', ({db}) => db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner), 'unsupported'],
    ['guardian on the profile', ({db}) => db.sqlite.prepare("INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,'t')").run(otherLearner,learner,otherLearner), 'unsupported'],
    ['notebook-only sources', ({db}) => db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(target), 'unsupported'],
    ['private sensitivity', ({db}) => db.sqlite.prepare("UPDATE subjects SET sensitivity='clinical' WHERE id=?").run(target), 'unsupported'],
    ['speech off for the notebook', ({db}) => db.sqlite.prepare(`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at) VALUES(?,1,0,?,'t')`).run(target,learner), 'unsupported'],
  ]) {
    const f = await fixture(t, {seeded:true});
    prepare(f);
    const job = await readJob(f.db, f.id);
    assert.equal(await seedDefaultGoalListening(f.db, job, f.env, now), expected, label);
    assert.equal(seededCount(f.db), 0, label);
    if (legacyGrant) assert.equal((await f.issue(f.env)).listen.basis.daily, undefined, label);
    else {
      assert.equal(await f.issue(f.env), undefined, label);
      assert.deepEqual(f.reads, [], label);
    }
  }
});

test('seeding is availability only: authorization is rechecked per grant, explicit pins win, and an in-flight default grant is never renewed', async t => {
  const {db,id,env,issue,lease} = await fixture(t, {seeded:true});
  const queued = await readJob(db, id);
  assert.equal(await seedDefaultGoalListening(db, queued, env, now), 'added');
  assert.equal(await seedDefaultGoalListening(db, queued, env, now), 'present');
  const seededId = await skillIdForKey(target, seededKey);
  const grant = await issue();
  assert.deepEqual({...grant.listen.basis.daily, skillUpdatedAt:undefined},
    {epoch:epochOf(db), skillId:seededId, skillKey:seededKey, skillUpdatedAt:undefined});
  for (const without of [{OPENAI_GOAL_LISTEN_LEARNER_IDS:undefined}, {OPENAI_GOAL_LISTEN_SUBJECT_IDS:undefined}, {OPENAI_ENABLED:'false'}])
    assert.equal(await issue({...env, ...without}), undefined, JSON.stringify(without));
  db.sqlite.prepare("UPDATE learner_settings SET role='child' WHERE user_id=?").run(learner);
  assert.equal(await issue(), undefined, 'a protected profile is never approved by the seeded skill');
  db.sqlite.prepare("UPDATE learner_settings SET role='adult' WHERE user_id=?").run(learner);
  const pin = basis => JSON.stringify({version:1,books:[{learnerId:learner,subjectId:target,locale:'de-DE',
    goalHash:grant.listen.basis.goalHash,basis}]});
  const current = (await issue()).listen.basis.daily;
  assert.equal(await issue({...env, OPENAI_GOAL_LISTEN_DAILY_PINS:pin({...current, epoch:current.epoch+1})}), undefined,
    'a stale explicit approval stays closed instead of falling back to the default');
  assert.deepEqual((await issue({...env, OPENAI_GOAL_LISTEN_DAILY_PINS:pin(current)})).listen.basis.daily, current);

  const {apply,body} = await lease();
  const leased = await readJob(db, id);
  const {proof} = await readGoalListenProof(db, leased, body, env);
  assert.deepEqual(proof.daily, current);
  const guard = bindings => goalListenGuardCurrent(db, leased, goalListenGuard(leased, proof, bindings));
  assert.equal(await guard(env), true);
  assert.equal(await guard({...env, OPENAI_GOAL_LISTEN_SUBJECT_IDS:'sub_05400000000000000001'}), false);
  assert.equal(await guard({...env, OPENAI_GOAL_LISTEN_BOOK_PINS:JSON.stringify({version:1,books:[{learnerId:learner,subjectId:target,
    locale:'de-DE',revision:0,goalHash:grant.listen.basis.goalHash}]})}), false, 'a new explicit decision replaces the default mid-flight');
  db.sqlite.prepare("UPDATE subjects SET title='Sổ đã đổi tên' WHERE id=?").run(target);
  assert.equal(await guard(env), false, 'an edit after lease closes this save');
  assert422(await apply(body, true), 'goal_audio_missing');
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(id).n, 0);
  // A later job re-derives from the current notebook; nothing from the old lease is reused.
  assert.equal((await issue()).listen.basis.daily.epoch, epochOf(db));
});

test('audit: unrelated reading edits against an explicit durable daily approval; stale approvals are never renewed', async t => {
  const rev = db => db.sqlite.prepare('SELECT revision FROM subjects WHERE id=?').get(target).revision;
  const edit = patch => db => updateSubject(db, learner, target, parseSubjectPatch({revision:rev(db), ...patch}), now);
  const findings = [];
  for (const [label, change, stales] of [
    ['link a Knowledge reading source', db => seedLibrarySource(db, target), false],
    ['reading lesson progress (revision only)', db => db.sqlite.prepare("UPDATE subjects SET revision=revision+1,progress_summary='Đọc xong' WHERE id=?").run(target), false],
    ['switch the lesson template to reading', edit({template:'reading'}), false],
    ['change notebook priority', edit({weight:4}), false],
    ['change reading item kinds in limits', edit({limits:{itemKinds:['choice','short']}}), true],
    ['rename the notebook', edit({title:'Sổ đọc tiếng Đức'}), true],
    ['edit the level', edit({level:'B1'}), true],
    ['edit the notebook prompt', edit({instructions:'Đọc chậm, giải thích từ mới.'}), true],
    ['edit the curriculum note', edit({curriculum:'Đọc báo ngắn'}), true],
  ]) {
    const {db,id,env,issue} = await fixture(t, {mixed:true, durable:true});
    // An exact seeded competency exists too, so a silent default fallback would be observable.
    db.sqlite.prepare(`INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
      VALUES(?,?,?,?,'Nghe hiểu tiếng Đức',?,9,'[]','active','user','t','t')`).run(await skillIdForKey(target, seededKey), target, learner, seededKey,
      'Xác định ý chính, ý định của người nói và chi tiết quan trọng khi nghe tiếng Đức trong tình huống quen thuộc.');
    const before = epochOf(db);
    assert.ok((await issue())?.listen.basis.daily, label);
    await change(db);
    const granted = await issue();
    findings.push([label, epochOf(db) !== before]);
    assert.equal(epochOf(db) !== before, stales, label);
    assert.equal(granted === undefined, stales, label);
    if (granted) assert.equal(granted.listen.basis.daily.skillId, skill, label);
    assert.equal(await seedDefaultGoalListening(db, await readJob(db, id), env, now), 'not_authorized', label);
  }
  t.diagnostic(JSON.stringify(findings));
});

test('default listening never enables Gọi Bột: the production config keeps live speaking off', () => {
  const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const production = config.slice(config.indexOf('"production": {'));
  const vars = JSON.parse('{' + /"vars": \{([^}]*)\}/.exec(production)[1] + '}');
  assert.equal(vars.SPEAKING_ENABLED, 'false');
  assert.equal(profileSpeakingConfig({...vars, OPENAI_API_KEY:'synthetic-not-a-key', SPEAKING_ROOM:{},
    SPEAKING_PRIVACY_VERIFIED:'true', SPEAKING_ENDPOINT_ZDR_VERIFIED:'true', SPEAKING_PER_LEARNER:'5', SPEAKING_PER_DAY:'20'}), null);
});

for (const [purpose, mode] of [['daily','audio'],['request','transcript'],['daily','help'],['request','no-play']]) {
  test(`sealed Goal ${purpose} grades ${mode} against the original item and records only independent hearing`, async t => {
    const { db,id,env,lease,hashes,entry,objects,bucket } = await fixture(t,{purpose,managed:true,locale:'de-DE'});
    const { context,apply,body } = await lease();
    assert.equal(context.managedEngineListening?.scope,purpose === 'daily' ? 'goal_primary' : 'goal_extra');
    const off = {...env, LEARN_ENGINE_REV2_LISTEN_ENABLED:undefined};
    await assert.rejects(apply(body,false,off),{status:409});
    db.sqlite.prepare(`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
      VALUES(?,1,0,?,'t')`).run(target,learner);
    await assert.rejects(apply(body,false),{status:409});
    db.sqlite.prepare('UPDATE ai_subject_controls SET tts_enabled=1 WHERE subject_id=?').run(target);
    for (const item of itemsOf(body))
      for (const row of item.rubric) row.description ??= 'Chấm ý hiểu đúng theo lời giải mẫu và chấp nhận diễn đạt tương đương.';
    const saved = await apply(body,false);
    assert.equal(saved.status,200,JSON.stringify(saved));
    const lesson = assertReceipt(db,saved.outcome,hashes);
    assert.deepEqual(await apply(body,false,off),{...saved,replayed:true});
    const lessonPayload = JSON.parse(db.sqlite.prepare('SELECT payload FROM learning_lessons WHERE id=?').get(lesson).payload);
    assert.deepEqual([lessonPayload.engineRevision,lessonPayload.listeningRevision],[2,1]);
    assert.equal(lessonPackageV3.safeParse(lessonPayload).success,true);
    assert.deepEqual(lessonPayload.items[0].audio,{...entry.audio,hashF:hashes.f,hashM:hashes.m,durationMs:300});
    assert.throws(()=>db.sqlite.prepare('UPDATE audio_assets SET lang=? WHERE hash=?').run('zh-CN',hashes.f),/audio_frozen/);
    assert.throws(()=>db.sqlite.prepare('UPDATE lesson_items SET audio_hash_f=? WHERE lesson_id=?').run(hashes.m,lesson),/engine_frozen/);
    const reader = await readLessonV2(db,learner,lesson);
    assert.deepEqual(reader.items[0].audio.src,{f:'/api/audio/'+hashes.f+'?lesson='+lesson,m:'/api/audio/'+hashes.m+'?lesson='+lesson});
    assert.equal(reader.items[0].audio.lines,undefined);
    assert.equal(reader.items[0].rubric,undefined);
    await assert.rejects(readLessonV2(db,otherLearner,lesson),{status:404});
    await assert.rejects(revealListening(db,learner,lesson,'i1','transcript'),{status:403});

    if (mode === 'transcript') {
      db.sqlite.prepare("UPDATE learner_settings SET preferences='{\"replaceAudioWithText\":true}' WHERE user_id=?").run(learner);
      const reveal = await revealListening(db,learner,lesson,'i1','transcript');
      assert.equal(reveal.support,'hint2');
      db.sqlite.prepare("UPDATE learner_settings SET preferences='{}' WHERE user_id=?").run(learner);
    }
    const playCount = mode === 'no-play' ? 0 : mode === 'help' ? entry.audio.maxPlays+1 : 1;
    for (let play=0;play<playCount;play++) await recordListeningPlay(db,learner,lesson,'i1');
    const answers = Object.fromEntries(itemsOf(body).map(item=>[item.id,{answer:item.solution}]));
    const edited = await saveDraft(db,learner,lesson,{revision:0,answers},now);
    await assert.rejects(saveDraft(db,learner,lesson,{revision:0,answers:{}},now),/thiết bị khác/);
    const input = parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:edited.revision});
    db.setSqlClock(now);
    const submission = await submitLesson(db,learner,lesson,input,now);
    assert.equal((await submitLesson(db,learner,lesson,input,now)).id,submission.id);
    const readAttempt = () => db.sqlite.prepare("SELECT id,stimulus,support,listening_plays FROM attempts WHERE submission_id=? AND item_id='i1'").get(submission.id);
    const attempt = readAttempt();
    const heard = mode === 'audio' || mode === 'help';
    assert.deepEqual([attempt.stimulus,attempt.support,attempt.listening_plays],
      [heard?'audio':'text', mode==='transcript'?'hint2':mode==='help'?'hint1':'none',playCount]);
    assert.throws(()=>db.sqlite.prepare("UPDATE attempts SET listening_plays=999 WHERE id=?").run(attempt.id),/engine_basis_frozen/);
    assert.throws(()=>db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,
      answer,support,context,status,day,created_at)
      SELECT 'old-writer',submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,2,
      answer,'none',context,'pending',day,created_at FROM attempts WHERE id=?`).run(attempt.id),/engine_basis_required/);
    if (entry.audio.transcript === 'after_answer')
      assert.equal((await revealListening(db,learner,lesson,'i1','transcript')).support,'hint2');
    assert.deepEqual(readAttempt(),attempt);
    const next = new Date(+now+60_000);
    db.setSqlClock(next);
    await recoverAssessmentHandoff(db,{...off,AI_QUEUE:{send:async()=>{}}},next);
    const assessmentId = db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id).ai_job_id;
    assert.ok(assessmentId);
    const grader = {...client,scopes:['jobs:assess'],purposes:['submission'],triggers:['on_demand','deferred']};
    const leaseInput={kinds:['assess'],jobId:assessmentId,max:1,runner,capabilities:[...capabilities,'local-grading']};
    assert.deepEqual(await leaseJobs(db,grader,leaseInput,'test',next,off),[]);
    const [active] = await leaseJobs(db,grader,{
      ...leaseInput,capabilities:[...leaseInput.capabilities,'lesson-engine-listening-v1'],
    },'test',next,off);
    assert.ok(active);
    const snapshot = JSON.parse((await readJob(db,assessmentId)).context_snapshot);
    assert.equal(snapshot.listeningRevision,1);
    assert.deepEqual(snapshot.attempts[0].transcript,entry.audio.lines);
    assert.ok(!('listening' in snapshot.attempts[0]));
    assert.throws(()=>db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,job_id,engine_revision,result,score,feedback,created_at)
      VALUES('old-grader',?,'ai',?,2,'correct',1,'Wrong engine','t')`).run(attempt.id,assessmentId),/listening_grader_required/);
    const result = engineAssessment(snapshot,'ungueltiger Ausschnitt');
    for (const [index, grade] of result.grades.entries())
      for (const score of grade.rubricScores)
        if (index > 0 || heard) score.quote=snapshot.attempts[index].answer;
    let calls=0;
    const graded = await processJob({
      // A runner can still be handed a snapshot written by the previous binary.
      context:async()=>({...snapshot,attempts:snapshot.attempts.map(a=>({
        ...a,listening:{stimulus:attempt.stimulus,plays:playCount},hashF:hashes.f,
      }))}), heartbeat:async()=>({}), state:async()=>{
        const job=await readJob(db,assessmentId);
        return {...job,outcome:JSON.parse(job.outcome??'null')};
      },
      result:async(_lease,data,dry)=>{
        const response=await applyResult(db,grader,assessmentId,active.leaseToken,data,dry,next);
        return {status:response.status,body:response};
      },
      fail:async(_lease,reason)=>assert.fail(reason),
    },active,{name:'openai',queueVision:true,async run({user,modelOverride,images}) {
      calls++;
      assert.equal(modelOverride,'gpt-6.2-sol');
      assert.equal(images.length,0);
      const sent = JSON.parse(user);
      assert.deepEqual(sent.attempts[0].transcript,entry.audio.lines);
      assert.ok(sent.attempts.every(item=>!('listening' in item) && !('stimulus' in item) && !('plays' in item)));
      assert.ok(!('listeningRevision' in sent));
      assert.ok(!user.includes(hashes.f));
      return {json:result,usage:result.usage};
    }});
    assert.equal(calls,1);
    assert.equal(graded.status,'succeeded',JSON.stringify(graded));
    const grade = db.sqlite.prepare('SELECT * FROM grades WHERE attempt_id=?').get(attempt.id);
    assert.equal(grade.result,heard?'correct':'ungradable');
    assert.equal(grade.engine_revision,2);
    assert.equal(grade.listening_revision,1);
    assert.equal((await skillEvidence(db,learner,skill)).some(row=>row.id===attempt.id),mode==='audio');
    const nextPlan = await buildPlanContext(db,await readJob(db,id),'test');
    const recent = nextPlan.subjects[0].recentLessons.find(lesson=>lesson.lessonId===saved.outcome.goalAssignment.delivery.lessonId);
    assert.equal(recent?.items.find(item=>item.itemId==='i1')?.attemptId,mode==='audio'?attempt.id:null);
    assert.equal(db.sqlite.prepare('SELECT speech_calls FROM ai_jobs WHERE id=?').get(id).speech_calls,0);
    if (mode === 'audio') {
      await completeLesson(db,learner,lesson,true,(await readLessonV2(db,learner,lesson)).updated,next);
      const cutoff = new Date(+now+168*60*60*1000);
      await assertPlaybackWindow(db,bucket,learner,lesson,[hashes.f,hashes.m],cutoff);
      const backup = await createBackup(db,learner,next);
      const proof={goalAudioManifest:env.GOAL_LISTEN_AUDIO_MANIFEST,readGoalAudio:key=>objects.get(key)?.bytes};
      assert.throws(()=>buildRestoreSql(backup),/trusted audio manifest/);
      assert.throws(()=>buildRestoreSql(backup,{...proof,readGoalAudio:key=>{
        const bytes=objects.get(key)?.bytes.slice();
        bytes[bytes.length-1]^=1;
        return bytes;
      }}),/verified audio objects/);
      assert.throws(()=>buildRestoreSql({...backup,tables:{...backup.tables,
        audio_assets:backup.tables.audio_assets.filter(asset=>asset.hash!==hashes.f),
      }},proof),/invalid sealed listening audio/);
      for (const change of ['swap','script','voices']) {
        const tampered = structuredClone(backup);
        const row=tampered.tables.lesson_items.find(row=>row.lesson_id===lesson && row.item_id==='i1');
        const issued=tampered.tables.learning_lessons.find(row=>row.id===lesson);
        const payload=JSON.parse(issued.payload), projection=JSON.parse(row.payload);
        if (change==='swap') {
          [row.audio_hash_f,row.audio_hash_m]=[row.audio_hash_m,row.audio_hash_f];
          const origin=tampered.tables.ai_jobs.find(row=>row.id===id);
          const outcome=JSON.parse(origin.outcome);
          outcome.goalAssignment.delivery.audioRefs=[['i1',hashes.m,hashes.f]];
          origin.outcome=JSON.stringify(outcome);
        }
        if (change==='voices')
          tampered.tables.audio_assets.find(row=>row.hash===hashes.f).voices='["untrusted","untrusted"]';
        for (const audio of [payload.items[0].audio, projection.audio]) {
          if (change==='swap') [audio.hashF,audio.hashM]=[audio.hashM,audio.hashF];
          if (change==='script') audio.lines[0].text='Verändertes Beispiel.';
        }
        issued.payload=JSON.stringify(payload);
        row.payload=JSON.stringify(projection);
        assert.throws(()=>buildRestoreSql(tampered,proof),/invalid sealed listening audio/,change);
      }
      const restored = memoryDb({through:'0101'});
      t.after(()=>restored.sqlite.close());
      const sql=buildRestoreSql(backup,proof);
      restored.sqlite.exec(sql);
      await assertHistoryOnly(restored,learner,lesson,[hashes.f,hashes.m],cutoff,{kind:'goal-bank',sql,objects});
      assert.deepEqual(restored.sqlite.prepare('SELECT * FROM grades WHERE id=?').get(grade.id),grade);
      assert.deepEqual(await readLessonV2(restored,learner,lesson),await readLessonV2(db,learner,lesson));
      assert.deepEqual(restored.sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
    }
  });
}

test('flag-off discards the prepared listening grant without publishing or replacing yesterday’s lesson', async t=>{
  const {db,id,lease,env,bucket,prior} = await fixture(t,{managed:true,prepared:true});
  const {apply,body,context} = await lease();
  assert.equal(context.managedEngineListening?.scope,'goal_primary');
  for (const item of itemsOf(body))
    for (const criterion of item.rubric) criterion.description ??= 'Chấm ý phù hợp với ngữ liệu đã giao.';
  const before = db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior);
  assert.deepEqual((await apply(body,false)).outcome,{prepared:true});
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,0);
  assert.deepEqual(await applyPreparedDaily(db,midnight,undefined,bucket,[],env,{
    goalListen:env,managedListeningIssuance:'false',
  }),{failed:0});
  const ended=await readJob(db,id);
  assert.equal(ended.status,'failed');
  assert.deepEqual(JSON.parse(ended.outcome),{reason:'daily_context_changed',goalAssignment:{protocol:1}});
  assert.equal(db.sqlite.prepare('SELECT count(*) n FROM prepared_daily_plans WHERE job_id=?').get(id).n,0);
  assert.deepEqual(db.sqlite.prepare('SELECT * FROM learning_lessons WHERE id=?').get(prior),before);
});

test('listening extras require self-request before authoring, at result intake, and inside the write batch', async t=>{
  for (const stage of ['before lease','before result','mode changed','inside batch']) {
    const {db,id,lease,env,refId,issue,entry,bucket}=await fixture(t,{purpose:'request',managed:true});
    const delegate=()=>db.sqlite.prepare('UPDATE learner_requests SET created_by=? WHERE id=?').run(otherLearner,refId);
    if (stage==='before lease') {
      delegate();
      assert.equal(await issue(),undefined);
      const [active]=await leaseJobs(db,client,{kinds:['plan'],jobId:id,max:1,capabilities,runner},'test',now,env);
      const context=JSON.parse((await readJob(db,id)).context_snapshot);
      assert.equal(context.goalAssignment.listen,undefined);
      assert.equal(context.managedEngineListening,undefined);
      const unscoped=draft(context,entry,refId);
      assert.equal((await applyResult(db,client,id,active.leaseToken,unscoped,true,now,undefined,bucket,[],{
        goalListen:env,managedListeningIssuance:'true',
      })).status,422);
    } else {
      const {apply,body,context}=await lease();
      assert.equal(context.managedEngineListening.requestId,refId);
      for (const item of itemsOf(body))
        for (const criterion of item.rubric) criterion.description ??= 'Chấm ý phù hợp với ngữ liệu đã giao.';
      if (stage==='before result') {
        const unscoped=structuredClone(body);
        unscoped.explorations[0].subjectId=null;
        assert422(await apply(unscoped),'listening_scope');
        delegate();
      }
      else if (stage==='mode changed')
        db.sqlite.prepare("UPDATE learner_requests SET metadata=json_set(metadata,'$.mode','practice') WHERE id=?").run(refId);
      else {
        const batch=db.batch;
        db.batch=async statements=>{
          if (statements.some(statement=>statement.sql.startsWith('UPDATE ai_jobs SET apply_token='))) delegate();
          return batch(statements);
        };
      }
      await assert.rejects(apply(body,false),{status:409});
    }
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals').get().n,0);
    assert.equal(db.sqlite.prepare('SELECT result_lesson_id FROM learner_requests WHERE id=?').get(refId).result_lesson_id,null);
  }
});


test('Goal fresh applied result never uses old bank bytes; exact future lesson ID, receipt and restore work on both locales',async t=>{
  for(const [locale,managed] of [['de-DE',false],['zh-CN',false],['de-DE',true]]){
    const e=await fixture(t,{locale,fresh:true,managed});
    const {db,id,env,hashes,objects}=e;
    const {context,apply,body}=await e.lease();
    context.goalFreshAudio=1;
    if(managed)for(const item of itemsOf(body))for(const criterion of item.rubric)criterion.description ??='Chấm ý hiểu dựa theo ngữ liệu đã giao.';
    body.contextHash=context.contextHash=await contextHash({...context,contextHash:undefined});
    db.sqlite.prepare('UPDATE ai_jobs SET context_snapshot=?,context_hash=? WHERE id=?')
      .run(JSON.stringify(context),context.contextHash,id);
    env.OPENAI_GOAL_LISTEN_FRESH='1';
    const job=await readJob(db,id);
    const recipe=await freshGoalRecipe(job,context.goalAssignment.listen,env.GOAL_LISTEN_AUDIO_MANIFEST);
    assert.ok(recipe);
    const withoutFresh=await apply(body);
    assert.equal(withoutFresh.status,422);
    assert(withoutFresh.errors.some(issue=>issue.code==='goal_audio_missing'));
    const {Miniflare}=await import('miniflare');
    const mf=new Miniflare({modules:true,script:'export default {fetch:()=>new Response()}',
      d1Databases:{DB:'synthetic-fresh-goal-'+locale},r2Buckets:{UPLOADS:'synthetic-goal-uploads-'+locale,BACKUPS:'synthetic-goal-backups-'+locale},
      compatibilityDate:'2026-05-15'});
    t.after(()=>mf.dispose());
    const localR2=await mf.getR2Bucket('UPLOADS');
    const upsertAsset=db.sqlite.prepare(`INSERT INTO audio_assets(hash,r2_key,lang,rate,voices,bytes,duration_ms,created_job_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    for(const variant of recipe.variants){
      const dur=variant.role==='f'?210:310;
      const bytes=new Uint8Array(pcmWav([new Uint8Array(48*dur).fill(variant.role==='f'?3:4)]));
      const digest=await audioByteDigest(bytes.buffer);
      assert.equal(await claimScopedAudioWrite(db,{hash:variant.hash,lessonId:recipe.lessonId,jobId:id,key:variant.key,at:now}),true);
      const put=await localR2.put(variant.key,bytes,{onlyIf:{etagDoesNotMatch:'*'}});
      const version=put.version;
      assert.notEqual(variant.hash,hashes[variant.role]);
      objects.set(variant.key,{key:variant.key,size:bytes.length,bytes,version,httpMetadata:{contentType:'audio/wav'}});
      upsertAsset.run(variant.hash,variant.key,locale,recipe.audio.rate,JSON.stringify(variant.voices),bytes.length,dur,id,'t');
      db.sqlite.prepare('INSERT INTO audio_asset_digests VALUES(?,?)').run(variant.hash,digest);
      db.sqlite.prepare('INSERT INTO scoped_audio_versions VALUES(?,?,?,?,?,?,?,?)')
        .run(variant.hash,recipe.lessonId,variant.key,version,digest,bytes.length,variant.role,id);
    }
    const blocked=await apply(body,true,{...env,OPENAI_GOAL_LISTEN_FRESH:undefined});
    assert.equal(blocked.status,422);
    const m=recipe.variants[1], original=objects.get(m.key);
    objects.set(m.key,{...original,version:'other-same-bytes'});
    assert.equal((await apply(body)).status,422);
    objects.set(m.key,original);
    const saved=await apply(body,false);
    assert.equal(saved.status,200,JSON.stringify(saved));
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM lesson_engine_seals WHERE lesson_id=?').get(recipe.lessonId).n,Number(managed));
    assert.deepEqual(saved.outcome.goalAssignment.delivery.audioRefs.map(item=>item.slice(1)),[recipe.variants.map(item=>item.hash)]);
    assert.equal(saved.outcome.goalAssignment.delivery.lessonId,recipe.lessonId);
    const answers=Object.fromEntries(itemsOf(body).map(item=>[item.id,{answer:item.solution}]));
    await recordListeningPlay(db,learner,recipe.lessonId,'i1');
    const edited=await saveDraft(db,learner,recipe.lessonId,{revision:0,answers},now);
    db.setSqlClock(now);
    const submission=await submitLesson(db,learner,recipe.lessonId,parseSubmission({clientSubmissionId:crypto.randomUUID(),draftRevision:edited.revision}),now);
    const submitted=db.sqlite.prepare('SELECT * FROM submissions WHERE id=?').get(submission.id);
    // Exact real submission; use the existing synthetic grade fixture only
    // for unsettled answers, never a provider call.
    if(managed&&submitted.status!=='graded'){
      const graded=new Date(+now+60_000);db.setSqlClock(graded);
      await recoverAssessmentHandoff(db,{...env,AI_QUEUE:{send:async()=>{}}},graded);
      const assessmentId=db.sqlite.prepare('SELECT ai_job_id FROM submissions WHERE id=?').get(submission.id).ai_job_id;
      const grader={...client,scopes:['jobs:assess'],purposes:['submission'],triggers:['on_demand','deferred']};
      const [active]=await leaseJobs(db,grader,{kinds:['assess'],jobId:assessmentId,max:1,runner,capabilities:[...capabilities,'local-grading','lesson-engine-listening-v1']},'test',graded,env);
      assert(active);
      const basis=JSON.parse((await readJob(db,assessmentId)).context_snapshot);
      const result=engineAssessment(basis,'synthetic');
      for(const [index,grade] of result.grades.entries())for(const score of grade.rubricScores)score.quote=basis.attempts[index].answer;
      assert.equal((await applyResult(db,grader,assessmentId,active.leaseToken,result,false,graded)).status,200);
    }else if(submitted.status!=='graded'){
      const graded=new Date(+now+60_000).toISOString();
      for(const attempt of db.sqlite.prepare('SELECT * FROM attempts WHERE submission_id=?').all(submission.id)){
        if(attempt.status==='graded')continue;
        const grade='fixture-grade-'+attempt.id;
        db.sqlite.prepare("INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at) VALUES(?,?,'admin','partial',.5,'fixture',?)").run(grade,attempt.id,graded);
        db.sqlite.prepare("UPDATE attempts SET status='graded',current_grade_id=? WHERE id=?").run(grade,attempt.id);
      }
      db.sqlite.prepare("UPDATE submissions SET status='graded',graded_at=? WHERE id=?").run(graded,submission.id);
      db.sqlite.prepare("UPDATE assessment_work SET phase='stopped',due_at=NULL,token=NULL,lease_until=NULL,job_id=NULL,job_expires_at=NULL,slot=NULL WHERE submission_id=?").run(submission.id);
      db.sqlite.prepare("UPDATE ai_jobs SET status='cancelled' WHERE kind='assess' AND ref_id=?").run(submission.id);
    }
    await completeLesson(db,learner,recipe.lessonId,true,(await readLessonV2(db,learner,recipe.lessonId)).updated,new Date(+now+60_000));
    const after=new Date(+now+168*60*60*1000);
    if(managed){
      // A linked assessment receipt remains an intentional hold until the
      // normal recovery scheduler has closed its successfully completed job.
      db.setSqlClock(after);
      await dispatchLinkedAssessment(db,{...env,AI_QUEUE:{send:async()=>assert.fail('finalized assessment must not dispatch')}});
    }
    const snapshot=await createBackup(db,'staging',after);
    const restoreInputs={goalAudioManifest:env.GOAL_LISTEN_AUDIO_MANIFEST,readListeningAudio:key=>objects.get(key)?.bytes};
    const restore=buildRestoreSql(snapshot,restoreInputs);
    assert.match(restore,/scoped_audio_versions/);
    const workerd=await mf.getD1Database('DB'), backups=await mf.getR2Bucket('BACKUPS');
    const definitions=db.sqlite.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END,rowid").all();
    await workerd.batch(definitions.map(row=>workerd.prepare(row.sql)));
    for(const row of db.sqlite.prepare('SELECT * FROM user').all()){
      const keys=Object.keys(row);
      await workerd.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).bind(...keys.map(k=>row[k])).run();
    }
    await workerd.batch(restore.trim().split('\n').map(sql=>workerd.prepare(sql)));
    const [freshF,freshM]=recipe.variants;
    const voices=[freshF.hash,freshM.hash];
    await assertPlaybackWindow(workerd,localR2,learner,recipe.lessonId,voices,after);
    assert.equal(await inspectScopedRetirement(workerd,freshF.hash,after),null,'legacy attestation cannot select Goal');
    assert.equal(await inspectScopedRetirement(workerd,freshF.hash,new Date(+after-1),true),null);
    assert(await inspectScopedRetirement(workerd,freshF.hash,after,true),'exact Goal delivery and final grades admit fresh audio: '+JSON.stringify({
      eligible:(await workerd.prepare('SELECT count(*) n FROM scoped_goal_retirement_lesson').first()).n,
      lesson:await workerd.prepare('SELECT completed_at FROM learning_lessons WHERE id=?').bind(recipe.lessonId).first(),
      submissions:(await workerd.prepare('SELECT status,created_at,graded_at FROM submissions WHERE lesson_id=?').bind(recipe.lessonId).all()).results,
      attempts:(await workerd.prepare('SELECT t.status,g.result,g.superseded_by FROM attempts t LEFT JOIN grades g ON g.id=t.current_grade_id WHERE t.lesson_id=?').bind(recipe.lessonId).all()).results,
      prepared:(await workerd.prepare('SELECT count(*) n FROM prepared_daily_plans').first()).n,
      work:(await workerd.prepare('SELECT phase FROM assessment_work WHERE lesson_id=?').bind(recipe.lessonId).all()).results,
      assess:(await workerd.prepare("SELECT status FROM ai_jobs WHERE kind='assess'").all()).results,
      audioItems:(await workerd.prepare("SELECT item_id,stimulus FROM lesson_items WHERE lesson_id=? AND (audio_hash_f=? OR audio_hash_m=?)").bind(recipe.lessonId,freshF.hash,freshF.hash).all()).results,
      originals:(await workerd.prepare('SELECT count(*) n FROM listening_original_voices').first()).n,
    }));
    const gate={policy:'new-scoped-ordinary-and-fresh-goal-short/v2',environment:'staging',deploymentId:'learning-hub-staging',
      effectiveWriter:'verified',protectedRestore:'verified',copyCustody:'verified',verifiedAt:after.toISOString(),expiresAt:new Date(+after+86400000).toISOString()};
    const base={ENVIRONMENT:'staging',DEPLOYMENT_ID:'learning-hub-staging',DB:workerd,UPLOADS:localR2,BUCKET:backups,
      LEARN_SCOPED_AUDIO_RETIREMENT:'1',LEARN_SCOPED_AUDIO_RETIREMENT_ATTESTATION:JSON.stringify(gate)};
    const held=await runScopedR2Retirement({...base,GOAL_LISTEN_AUDIO_MANIFEST:'invalid'},after,()=>after);
    assert.equal(held.removed,0);
    assert(await localR2.head(freshF.key));assert(await localR2.head(freshM.key));
    const completed=await runScopedR2Retirement({...base,GOAL_LISTEN_AUDIO_MANIFEST:env.GOAL_LISTEN_AUDIO_MANIFEST},after,()=>after);
    assert.equal(completed.removed,2,JSON.stringify(completed));
    assert.equal(await localR2.head(freshF.key),null);assert.equal(await localR2.head(freshM.key),null);
    const historical=await createBackup(workerd,'staging',after);
    const digest=createHash('sha256').update((await import('../lib/ai-jobs/context/common.ts')).canonical(historical)).digest('hex');
    const restored=memoryDb({through:'0112'});t.after(()=>restored.sqlite.close());
    for(const row of db.sqlite.prepare('SELECT * FROM user').all()){
      const keys=Object.keys(row);
      restored.sqlite.prepare(`INSERT INTO user(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));
    }
    const afterProof={goalAudioManifest:env.GOAL_LISTEN_AUDIO_MANIFEST,trustedHistorySnapshotSha256:digest};
    assert.throws(()=>buildRestoreSql(historical,{...afterProof,goalAudioManifest:undefined}),/manifest/);
    const sql=buildRestoreSql(historical,afterProof);
    restored.sqlite.exec(sql);
    await assertHistoryOnly(restored,learner,recipe.lessonId,voices,after,managed?{kind:'fresh-goal',sql}:undefined);
    assert.deepEqual(restored.sqlite.prepare('SELECT score,result FROM grades ORDER BY id').all(),db.sqlite.prepare('SELECT score,result FROM grades ORDER BY id').all());
    assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM scoped_audio_retirements WHERE removed_at IS NOT NULL').get().n,2);
  }
});


test('Goal fresh reservation atomically limits three jobs per notebook and preserves every existing speech gate',async t=>{
  const e=await fixture(t,{fresh:true});
  const {db,id,env}=e;
  const {context}=await e.lease();
  db.setSqlClock(now);
  const original=db.sqlite.prepare('SELECT * FROM ai_jobs WHERE id=?').get(id);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET speech_calls=speech_calls+1 WHERE id=?").run(id).changes,0);
  const native={enabled:true,providerPermit:true,maxPerJob:12};
  // This fixture stands in for current verified Goal authority; negative
  // branches below deny both before and after the atomic ledger charge.
  const allowed={sql:'1',bindings:[]}, denied={sql:'0',bindings:[]};
  const source=async (i,fresh=true,targetDb=db)=>{
    const jobId='job_scope_fresh_'+i;
    const date=new Date(+now-i*86_400_000).toISOString().slice(0,10);
    const snapshot={...context,jobId,learningDay:date,...(fresh?{goalFreshAudio:1}:{})};
    snapshot.contextHash=await contextHash({...snapshot,contextHash:undefined});
    const row={...original,id:jobId,learning_day:date,dedupe_key:'fresh-synthetic-'+i,context_hash:snapshot.contextHash,
      context_snapshot:JSON.stringify(snapshot),speech_calls:0,
      expires_at:'2099-01-01T10:00:00.000Z',lease_expires_at:'2099-01-01T10:00:00.000Z'};
    const keys=Object.keys(row);
    targetDb.sqlite.prepare(`INSERT INTO ai_jobs(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...keys.map(k=>row[k]));
    const recipe=await freshGoalRecipe(row,snapshot.goalAssignment.listen,env.GOAL_LISTEN_AUDIO_MANIFEST);
    assert.ok(recipe);
    return {row,recipe};
  };
  const unmarked=await source(1,false);
  assert.equal(await reserveFreshGoalAudio(db,native,unmarked.row,unmarked.recipe,allowed,now),false);
  const jobs=await Promise.all([2,3,4,5].map(i=>source(i)));
  const one=jobs[0];
  assert.equal(await reserveFreshGoalAudio(db,{...native,enabled:false},one.row,one.recipe,allowed,now),false);
  assert.equal(await reserveFreshGoalAudio(db,{...native,providerPermit:false},one.row,one.recipe,allowed,now),false);
  assert.equal(await reserveFreshGoalAudio(db,{...native,maxPerJob:7},one.row,one.recipe,allowed,now),false);
  assert.equal(await reserveFreshGoalAudio(db,native,one.row,one.recipe,denied,now),false);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET speech_calls=speech_calls+8 WHERE id=?").run(one.row.id).changes,0);
  const admitted=await Promise.all(jobs.map(({row,recipe})=>reserveFreshGoalAudio(db,native,row,recipe,allowed,now)));
  assert.equal(admitted.filter(Boolean).length,3);
  assert.equal(admitted[0],true);
  assert.equal(await reserveFreshGoalAudio(db,native,one.row,one.recipe,allowed,now),false);
  assert.equal(db.sqlite.prepare("SELECT speech_calls n FROM ai_jobs WHERE id=?").get(one.row.id).n,8);
  assert.equal(db.sqlite.prepare("UPDATE ai_jobs SET speech_calls=speech_calls+1 WHERE id=?").run(one.row.id).changes,0);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,0,denied,now),false);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,0,allowed,now),true);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,0,allowed,now),false);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,8,allowed,now),false);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,1,allowed,new Date(+now+86400000)),false);
  // A protected restore does not carry the durable admission journal, so
  // it cancels unresolved old marked leases and blocks new fresh permits
  // for the restored day rather than quietly resetting the quota.
  const snapshot=await createBackup(db,learner,now);
  const restored=memoryDb({through:'0111'});t.after(()=>restored.sqlite.close());
  restored.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Fixture','fixture@example.test','learner','active',1)").run(learner);
  restored.sqlite.exec(buildRestoreSql(snapshot));
  assert.equal(restored.sqlite.prepare("SELECT count(*) n FROM backup_events WHERE created_by='system:fresh-goal-restore-fence'").get().n,1);
  assert.equal(restored.sqlite.prepare('SELECT status FROM ai_jobs WHERE id=?').get(one.row.id).status,'cancelled');
  assert.equal(restored.sqlite.prepare('SELECT count(*) n FROM goal_fresh_audio_admissions').get().n,0);
  const newJob=await source(8,true,restored);
  assert.equal(await reserveFreshGoalAudio(restored,native,newJob.row,newJob.recipe,allowed,now),false);
  assert.equal(restored.sqlite.prepare('SELECT speech_calls n FROM ai_jobs WHERE id=?').get(newJob.row.id).n,0);
  restored.sqlite.prepare("UPDATE backup_events SET created_at='2000-01-01T00:00:00.000Z' WHERE created_by='system:fresh-goal-restore-fence'").run();
  assert.equal(await reserveFreshGoalAudio(restored,native,newJob.row,newJob.recipe,allowed,now),true);

  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook',revision=revision+1 WHERE id=?").run(one.row.subject_id);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,1,allowed,now),false);
  db.sqlite.prepare("UPDATE subjects SET source_scope='supplemental',revision=revision+1 WHERE id=?").run(one.row.subject_id);
  assert.equal(await markFreshGoalSpeechAttempt(db,native,one.row,one.recipe,1,allowed,now),false);
  assert.equal(db.sqlite.prepare("SELECT count(*) n FROM goal_fresh_audio_attempts").get().n,1);
});

test('native Goal fresh Worker obtains eight one-use permits and persists the new two-voice pair without an author/model call',async t=>{
  for(const [locale,ambiguous] of [['de-DE',false],['zh-CN',false],['de-DE',true]]){
    const e=await fixture(t,{locale,purpose:'request',fixed:true,mixed:true,firstSkill:true,durable:true,fresh:true});
    const {db,env,objects,requestInput,hashes}=e;
    if(locale==='de-DE')env.GOAL_GERMAN_BAKERY_SEED_PIN=germanSeedPin;
    env.GOAL_ASSIGNMENT_WRITER=JSON.stringify({fromDay:day,books:[{learnerId:learner,subjectId:target}]});
    env.OPENAI_GOAL_LISTEN_FRESH='1';
    env.LH_AUDIO_LESSON_KEYS='1';
    let jobId;
    env.AI_QUEUE={async send(job){jobId=job.jobId;}};
    await createRequest(db,env,learner,learner,parseRequest(requestInput),new Date());
    assert.match(jobId,/^job_/);
    env.UPLOADS.put=async (key,bytes,options)=>{
      assert.equal(options.onlyIf.etagDoesNotMatch,'*');
      if(objects.has(key))return null;
      const row={key,size:bytes.byteLength,bytes:new Uint8Array(bytes),version:crypto.randomUUID(),
        etag:crypto.randomUUID(),httpMetadata:options.httpMetadata,customMetadata:options.customMetadata};
      objects.set(key,row);
      return row;
    };
    let acks=0,languageCalls=0;
    const requests=[];
    const speech=async(url,init)=>{
      assert.equal(url,'https://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini');
      assert.equal(init.headers.Upgrade,'websocket');
      languageCalls++;
      if(ambiguous&&languageCalls===1)throw Error('artificial lost speech reply');
      const handlers=new Map();
      const emit=value=>queueMicrotask(()=>handlers.get('message')?.({data:JSON.stringify(value)}));
      const stream={response_id:'response',item_id:'item',output_index:0,content_index:0};
      return {status:101,webSocket:{
        addEventListener:(type,fn)=>handlers.set(type,fn),removeEventListener:type=>handlers.delete(type),
        accept:()=>emit({type:'session.created'}),close(){},
        send(payload){
          const event=JSON.parse(payload);
          if(event.type==='session.update')return emit({type:'session.updated',session:event.session});
          assert.equal(event.type,'response.create');
          const text=event.response.input[0].content[0].text, voice=event.response.audio.output.voice;
          requests.push({text,voice});
          emit({type:'response.created',response:{id:'response'}});
          emit({type:'response.output_audio.delta',...stream,delta:voice==='marin'?'CAA=':'EAA='});
          emit({type:'response.output_audio.done',...stream});
          emit({type:'response.output_audio_transcript.done',...stream,transcript:text});
          emit({type:'response.done',response:{id:'response',status:'completed'}});
        },
      }};
    };
    const run=()=>consumeOpenAi({messages:[{body:{jobId},ack:()=>acks++,retry:()=>assert.fail('never retry Goal audio ambiguously')}]},
      env,()=>assert.fail('fixed case must not call author'),speech);
    await run();
    const saved=await readJob(db,jobId);
    if(ambiguous){
      assert.equal(saved.status,'failed');
      assert.equal(saved.speech_calls,8);
      assert.equal(saved.openai_calls,0);
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM learning_lessons WHERE origin_job_id=?').get(jobId).n,0);
      assert.equal(db.sqlite.prepare('SELECT count(*) n FROM scoped_audio_versions WHERE origin_job_id=?').get(jobId).n,0);
      assert.equal(objects.size,2,'only the old catalogue objects exist');
      const count=languageCalls;
      assert(count>0&&count<=8);
      await run();
      assert.equal(languageCalls,count);
      assert.equal(acks,2);
      continue;
    }
    assert.equal(saved.status,'succeeded',JSON.stringify({error:saved.error,calls:saved.speech_calls,locale}));
    assert.equal(saved.speech_calls,8);
    assert.equal(saved.openai_calls,0);
    assert.equal(languageCalls,8);
    assert.equal(acks,1);
    const output=JSON.parse(saved.outcome).goalAssignment.delivery;
    const [,f,m]=output.audioRefs[0];
    assert.notEqual(f,hashes.f);
    assert.notEqual(m,hashes.m);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM scoped_audio_versions WHERE lesson_id=?').get(output.lessonId).n,2);
    assert.equal(db.sqlite.prepare('SELECT count(*) n FROM goal_fresh_audio_attempts WHERE job_id=?').get(jobId).n,8);
    assert.deepEqual([...new Set(requests.map(r=>r.text))].sort(),e.entry.audio.lines.map(line=>line.text).sort());
    await run();
    assert.equal(languageCalls,8);
    assert.equal(acks,2);
  }
});
