import { audioObservations } from '../scripts/offline/audio-observations.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryDb } from './d1-adapter.mjs';
import { audioInventory } from '../scripts/offline/audio-inventory.mjs';

const now = new Date('2026-04-01T10:00:00.000Z');
const first = '2026-03-20T10:00:00.000Z';
const latest = '2026-03-25T10:00:00.000Z';
const delayed = '2026-03-31T10:00:00.000Z';
const f = 'a'.repeat(64), m = 'b'.repeat(64), other = 'c'.repeat(64);
function fixture(t) {
  const { sqlite } = memoryDb({ through: '0108' });
  t.after(() => sqlite.close());
  const insert = (sql, ...args) => sqlite.prepare(sql).run(...args);
  insert(`INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
    VALUES('de','demo','Deutsch','skill','active','demo',?,?)`,first,first);
  insert(`INSERT INTO skills(id,subject_id,learner_id,key,name,origin,created_at,updated_at)
    VALUES('time','de','demo','time','Clock','user',?,?)`,first,first);
  insert(`INSERT INTO skill_states(skill_id,learner_id,subject_id,mastery,mastery_ceiling,
    dim_knowledge,dim_recognition,dim_application,dim_retention,attempts_total,evidence_hash,
    recompute_token,updated_at,next_review_day,listening)
    VALUES('time','demo','de','developing','developing',2,1,1,0,3,'demo','sample',?,
    '2026-04-03','{"round":2}')`,delayed);
  function asset(hash,role) {
    const key = 'demo/'+hash;
    insert(`INSERT INTO audio_assets(hash,lang,rate,voices,duration_ms,bytes,r2_key,created_job_id,created_at)
      VALUES(?,'de',1,'[]',1000,42,?,'sample',?)`,hash,key,first);
    if (!role) return;
    insert('INSERT INTO audio_asset_digests(hash,byte_sha256) VALUES(?,?)',hash,hash);
    if (role !== 'legacy') insert(`INSERT INTO listening_original_voices
      (hash,object_key,object_version,byte_sha256,bytes,voice_role,scope)
      VALUES(?,?,'sample',?,42,?,'lesson-listening-extended')`,hash,key,hash,role);
  }
  let day=18;
  function lesson(id,completed,voices) {
    insert(`INSERT INTO learning_lessons(id,user_id,payload,assigned_date,updated,subject_id,package_version,completed_at)
      VALUES(?,'demo','{}',?,?,'de','3',?)`,id,'2026-03-'+day++,delayed,completed);
    voices.forEach(([female,male],i) => insert(`INSERT INTO lesson_items
      (lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,
       auto_gradable,prompt_hash,payload,created_at,stimulus,audio_hash_f,audio_hash_m)
      VALUES(?,?,'demo','de','guided','recall','short','["time"]',1,1,'demo','{}',?,'audio',?,?)`,
      id,'i'+(i+1),first,female,male));
  }
  function submit(id,lessonId,created,graded,items,round=1) {
    insert(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
      VALUES(?,'demo',?,?,'sample',?,?,?)`,id,lessonId,id,graded?'graded':'grading',created,graded);
    for (const item of items) {
      const attempt=id+item;
      insert(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,
        activity,attempt_no,answer,support,context,status,day,created_at,stimulus,current_grade_id)
        VALUES(?,?,'demo',?,?,'de','["time"]','recall',?,'demo answer','none','lesson',?, ?,?,'audio',?)`,
        attempt,id,lessonId,item,round,graded?'graded':'pending',created.slice(0,10),created,graded?'g'+attempt:null);
      if (graded) insert(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,errors,created_at)
        VALUES(?,?,'auto','partial',0.5,'Try again','["clock"]',?)`,'g'+attempt,attempt,graded);
    }
  }
  return {sqlite,asset,lesson,submit};
}

function measure(sqlite,at=now) {
  const tables=['subjects','skills','skill_states','learning_lessons','lesson_items','attempts',
    'submissions','grades','audio_assets','audio_asset_digests','listening_original_voices'];
  const snapshot=()=>tables.map(table=>sqlite.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  sqlite.exec('PRAGMA query_only=ON');
  const before=snapshot();
  const reader=Object.freeze({get:(sql,...values)=>sqlite.prepare(sql).get(...values)});
  const counts=audioInventory(reader,at);
  assert.equal(reader.get('SELECT query_only FROM pragma_query_only').query_only,1);
  assert.deepEqual(snapshot(),before);
  return counts;
}

test('repeated items, shared voices, multiple attempts and a pending lesson',t=>{
  const {sqlite,asset,lesson,submit}=fixture(t);
  asset(f,'f'); asset(m,'m'); asset(other,'legacy');
  lesson('one',delayed,[[f,m],[f,m]]);
  lesson('two',null,[[f,other]]);
  submit('s1','one',first,latest,['i1','i2']);
  submit('s2','one',latest,delayed,['i1'],2);
  submit('s3','two',delayed,null,['i1']);
  assert.deepEqual(measure(sqlite),{
    catalogAssets:3,withoutOriginalReceipt:1,withoutDigestRow:0,digestOnly:1,
    audioItems:3,lessons:2,openLessons:1,femaleLinks:3,maleLinks:3,missingVoiceSlots:0,
    unlistedHashes:0,lessonAssetPairs:4,sharedHashes:1,attempts:4,attemptAssetPairs:8,
    openLessonAssetPairs:2,pendingAttemptAssetPairs:2,
    pendingAttempts:1,gradingSubmissions:1,verifiedSubmissions:2,unverifiedSubmissions:1,
    latestAt168h:1,latestOver168h:0,latestUnder168h:0,lessonsWithoutVerifiedTimeline:1,
    externalArchiveReferences:null,
  });
});

test('missing catalog evidence, incomplete dates and open work remain visible',t=>{
  const {sqlite,asset,lesson,submit}=fixture(t);
  asset(f,null);
  lesson('open',null,[[f,null]]);
  lesson('incomplete',delayed,[[f,m]]);
  submit('old','incomplete',first,latest,['i1']);
  submit('undated','incomplete','',delayed,['i1'],2);
  const c=measure(sqlite);
  assert.equal(c.withoutDigestRow,1);
  assert.equal(c.withoutOriginalReceipt,1);
  assert.equal(c.unlistedHashes,1);
  assert.equal(c.missingVoiceSlots,1);
  assert.equal(c.lessonsWithoutVerifiedTimeline,2);
  assert.equal(c.unverifiedSubmissions,1);
  assert.equal(c.latestOver168h,0);
  assert.equal(c.externalArchiveReferences,null);
});

test('submission time sets the age bucket even with a later grade',t=>{
  const {sqlite,asset,lesson,submit}=fixture(t);
  asset(f,'f'); asset(m,'m');
  lesson('delayed',delayed,[[f,m]]);
  submit('first','delayed',latest,delayed,['i1']);
  for (const [offset,key] of [[-1,'latestUnder168h'],[0,'latestAt168h'],[1,'latestOver168h']]) {
    const c=measure(sqlite,new Date(+now+offset));
    assert.equal(c[key],1);
    assert.equal(c.latestUnder168h+c.latestAt168h+c.latestOver168h,1);
  }
});

test('empty local inventory does not imply zero external references',t=>{
  const {sqlite}=fixture(t);
  const c=measure(sqlite);
  assert.equal(c.catalogAssets,0);
  assert.equal(c.externalArchiveReferences,null);
  assert.ok(Object.values(c).every(n=>n===0 || n===null));
});

test('two pending items on one submission count once per lesson and separately per attempt',t=>{
  const {sqlite,asset,lesson,submit}=fixture(t);
  asset(f,'f'); asset(m,'m');
  lesson('pending',null,[[f,m],[f,m]]);
  submit('earlier','pending',first,latest,['i1','i2']);
  submit('current','pending',delayed,null,['i1','i2'],2);
  const c=measure(sqlite);
  assert.equal(c.openLessonAssetPairs,2);
  assert.equal(c.pendingAttemptAssetPairs,4);
  assert.equal(c.pendingAttempts,2);
  assert.equal(c.gradingSubmissions,1);
  assert.equal(c.verifiedSubmissions,1);
  assert.equal(c.lessonsWithoutVerifiedTimeline,1);
  assert.equal(c.latestOver168h,0);
});

test('version and role observations preserve shared recent and open work separately from other sources',t=>{
  const current=fixture(t), earlier=fixture(t);
  for (const db of [current,earlier]) {
    db.asset(f,'f'); db.asset(m,'m');
    db.lesson('first',delayed,[[f,m]]);
    db.submit('old','first',first,latest,['i1']);
  }
  earlier.lesson('elsewhere',null,[[f,m]]);
  current.lesson('second',null,[[f,m],[f,m]]);
  current.submit('recent','second',delayed,delayed,['i1']);
  current.submit('pending','second',delayed,null,['i2']);
  const reader = ({sqlite}) => {
    sqlite.exec('PRAGMA query_only=ON');
    return Object.freeze({
      get:(sql,...values)=>sqlite.prepare(sql).get(...values),
      all:sql=>sqlite.prepare(sql).all(),
    });
  };
  const db=reader(current), restored=reader(earlier);
  const voice=db.get("SELECT * FROM listening_original_voices WHERE voice_role='f'");
  const copy={...voice,archiveKey:'sample',archiveVersion:'one'};
  const exports=['first','second'].map((backupId,index)=>({identity:{environment:'demo',deploymentId:'test',
    backupId,snapshotSha256:index ? m : f},voices:[copy]}));
  const previousWrites=[{...voice,state:'created'},{state:'unconfirmed',observation:'absent'}];
  const prepared=[{...voice,referenceId:'one'},{...voice,referenceId:'one'}];
  const snapshot = () => [db,restored].map(view=>['learning_lessons','attempts','grades','skill_states',
    'listening_original_voices','submissions'].map(name=>view.all('SELECT * FROM '+name+' ORDER BY rowid')));
  const before=snapshot();
  const report=audioObservations(db,now,{restored,exports,previousWrites,prepared,writing:[{referenceId:'draft'}]});
  assert.equal(report.recordedVersions,2);
  assert.equal(report.femaleRecordedVersions,1);
  assert.equal(report.maleRecordedVersions,1);
  assert.equal(report.slotsWithoutRoleReceipt,0);
  assert.equal(report.versionLessonPairs,4);
  assert.equal(report.versionAttemptPairs,6);
  assert.equal(report.sharedVersions,2);
  assert.equal(report.recentVersionAttemptPairs,2);
  assert.equal(report.openVersionLessonPairs,2);
  assert.equal(report.pendingVersionAttemptPairs,2);
  assert.equal(report.restoredOnlyBindings,2);
  assert.equal(report.currentOnlyBindings,4);
  assert.equal(report.observedArchiveVersions,1);
  assert.equal(report.observedExportLinks,2);
  assert.equal(report.unconfirmedWrites,1);
  assert.equal(report.priorWritesReportedAbsent,1);
  assert.equal(report.incompletePriorWrites,1);
  assert.equal(report.priorWritesWithoutMatchingReceipt,0);
  assert.equal(report.priorWritesWithoutLessonLink,0);
  assert.equal(report.preparedVersionLinks,1);
  assert.equal(report.incompleteWritingRows,1);
  assert.ok(Object.values(report).every(v=>v===null || Number.isInteger(v)));
  const partial=audioObservations(db,now);
  assert.equal(partial.restoredOnlyBindings,null);
  assert.equal(partial.observedExportLinks,null);
  assert.equal(partial.unconfirmedWrites,null);
  assert.equal(partial.preparedVersionLinks,null);
  assert.deepEqual(snapshot(),before);
});

test('incomplete export and legacy observations expose missing evidence separately',t=>{
  const {sqlite,asset,lesson}=fixture(t);
  asset(f,'legacy'); asset(m,'m');
  lesson('legacy',null,[[f,m]]);
  sqlite.exec('PRAGMA query_only=ON');
  const db={get:(sql,...values)=>sqlite.prepare(sql).get(...values),all:sql=>sqlite.prepare(sql).all()};
  const report=audioObservations(db,now,{exports:[{},{
    identity:{environment:'demo',deploymentId:'demo',backupId:'sample',snapshotSha256:m},
    voices:[{hash:f,voice_role:'f'}],
  }]});
  assert.equal(report.slotsWithoutRoleReceipt,1);
  assert.equal(report.incompleteExportRecords,2);
  assert.equal(report.incompleteArchiveRows,1);
  assert.equal(report.exportRowsMissingEvidence,1);
  assert.equal(report.exportRowsWithoutMatchingReceipt,0);
  assert.equal(report.externalArchiveReferences,null);
});

function readOnly(sqlite) {
  sqlite.exec('PRAGMA query_only=ON');
  return {get:(sql,...values)=>sqlite.prepare(sql).get(...values),all:sql=>sqlite.prepare(sql).all()};
}

test('archive identifiers survive partial evidence while comparisons require complete fields',t=>{
  const {sqlite,asset,lesson,submit}=fixture(t);
  asset(f,'f'); asset(m,'m');
  lesson('graded',delayed,[[f,m]]);
  submit('sample','graded',first,delayed,['i1']);
  const db=readOnly(sqlite);
  const history=()=>['learning_lessons','submissions','attempts','grades','skill_states',
    'listening_original_voices'].map(table=>db.all('SELECT * FROM '+table+' ORDER BY rowid'));
  const before=history();
  const voice=db.get("SELECT * FROM listening_original_voices WHERE voice_role='f'");
  const matched={...voice,archiveKey:'demo-copy',archiveVersion:'one'};
  const unmatched={...matched,object_version:'other',archiveVersion:'two'};
  const identity={environment:'demo',deploymentId:'test',backupId:'sample',snapshotSha256:m};
  const partial={archiveKey:'demo-copy',archiveVersion:'three',object_key:voice.object_key,
    object_version:voice.object_version,voice_role:'f'};
  const receipt={version:1,canonicalVersion:'sorted-json-utf8-v1',identity:{...identity,
    scope:'learning-hub-original-listening',format:4,exportedAt:delayed},voices:[matched]};
  const observe=exports=>audioObservations(db,now,{exports});
  const sample=observe([{identity,voices:[partial]}]);
  assert.equal(sample.observedArchiveVersions,1);
  assert.equal(sample.observedExportLinks,1);
  assert.equal(sample.incompleteExportRecords,1);
  assert.equal(sample.incompleteArchiveRows,1);
  assert.equal(sample.exportRowsMissingEvidence,1);
  assert.equal(sample.exportRowsWithoutMatchingReceipt,0);
  const combined=audioObservations(db,now,{exports:[
    receipt,{...receipt,voices:[unmatched]},{identity,voices:[matched]},
    {...receipt,voices:[partial]},{voices:[{archiveKey:'demo-copy',archiveVersion:'four',voice_role:'m'}]},
  ],previousWrites:[partial,matched,unmatched]});
  assert.equal(combined.observedArchiveVersions,4);
  assert.equal(combined.observedExportLinks,3);
  assert.equal(combined.incompleteExportHeaders,2);
  assert.equal(combined.incompleteExportRecords,3);
  assert.equal(combined.incompleteArchiveRows,2);
  assert.equal(combined.exportRowsMissingEvidence,3);
  assert.equal(combined.exportRowsWithoutMatchingReceipt,1);
  assert.equal(combined.exportRowsWithMatchingReceipt,1);
  assert.equal(combined.incompletePriorWrites,1);
  assert.equal(combined.priorWritesWithoutLessonLink,1);
  assert.equal(combined.priorWritesWithoutMatchingReceipt,1);
  for(const key of ['observedArchiveVersions','exportRowsMissingEvidence','exportRowsWithoutMatchingReceipt',
    'exportRowsWithMatchingReceipt','incompleteExportHeaders','incompleteArchiveRows']) {
    assert.equal(observe(undefined)[key],null);
    assert.equal(observe([])[key],0);
  }
  assert.deepEqual(history(),before);
});

test('unjoined items do not hide missing role receipts or inflate open and shared counts',t=>{
  const {sqlite,asset,lesson}=fixture(t);
  asset(f,'legacy'); asset(m,'m');
  lesson('valid',delayed,[[f,m]]);
  lesson('other',null,[[f,m]]);
  sqlite.prepare("UPDATE lesson_items SET learner_id=? WHERE lesson_id=?").run('other-demo','other');
  const report=audioObservations(readOnly(sqlite),now);
  assert.equal(report.audioItems,1);
  assert.equal(report.audioItemsWithoutMatchingLesson,1);
  assert.equal(report.slotsWithoutRoleReceipt,1);
  assert.equal(report.versionLessonPairs,1);
  assert.equal(report.sharedVersions,0);
  assert.equal(report.openVersionLessonPairs,0);
});
