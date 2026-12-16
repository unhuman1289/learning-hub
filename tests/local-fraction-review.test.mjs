import {test} from 'node:test';
import assert from 'node:assert/strict';
import {memoryDb} from './d1-adapter.mjs';
import {seedHistorical,learner,otherLearner,subject} from './fixtures/unified-assignment.mjs';
import {seedErrorEvidence} from './fixtures/error-revisit.mjs';
import {appointmentStep} from './fixtures/language-journey.mjs';
import {insertLessonV2} from '../lib/lesson-v2/store.ts';
import {recomputeSkill} from '../lib/learner-model/recompute.ts';
import {gradeLocalFractionReview} from '../lib/lesson-v2/local-fraction-review-question.ts';
import {dueLocalFractionReview,localFractionPin} from '../lib/lesson-v2/local-fraction-review.ts';

const raw=JSON.stringify({learner,guardian:otherLearner,subject,linkedAt:'2026-03-19T15:00:00.000Z'});
const grant=localFractionPin(raw,learner,subject);
const now=new Date('2026-03-29T08:00:00Z');

test('local practice pin requires one exact child/notebook and unchanged verified guardian link',()=>{
  assert.equal(grant?.guardian,otherLearner);
  for (const candidate of [undefined,'invalid',raw.replace('2026-',''),raw.replace(otherLearner,learner),raw.replace('}',',"extra":true}')])
    assert.equal(localFractionPin(candidate,learner,subject),undefined);
  assert.equal(localFractionPin(raw,otherLearner,subject),undefined);
  assert.equal(localFractionPin(raw,learner,'sub_00000000000000000000'),undefined);
});

test('first-party practice picks fixed material only with two genuine prior days in the exact sổ',async t=>{
  const db=memoryDb({through:'0070'});t.after(()=>db.sqlite.close());seedHistorical(db);
  const local=()=>dueLocalFractionReview(db,grant,now);
  db.sqlite.prepare("UPDATE subjects SET learning_purpose='knowledge',source_scope='supplemental' WHERE id=?").run(subject);
  for(const [id,role] of [[learner,'child'],[otherLearner,'adult']]) {
    db.sqlite.prepare("INSERT INTO learner_settings(user_id,role,updated) VALUES(?,?,'t') ON CONFLICT(user_id) DO UPDATE SET role=excluded.role").run(id,role);
  }
  assert.equal(await local(),undefined);
  db.sqlite.prepare('INSERT INTO guardians(guardian_id,learner_id,created_by,created_at) VALUES(?,?,?,?)')
    .run(otherLearner,learner,otherLearner,grant.linkedAt);
  assert.equal(await local(),undefined);
  const skill='sk_fraction-local';
  db.sqlite.prepare("INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at) VALUES(?,?,?,'fraction','Phân số','active','user','t','t')").run(skill,subject,learner);
  const add=async day=>{
    const draft=appointmentStep('write',{skill}).lesson;
    draft.items[0].prompt='Bài giả lập về so sánh phân số khác mẫu.';
    const id=await insertLessonV2(db,{learnerId:learner,subjectId:subject,day,lesson:draft});
    seedErrorEvidence(db,{learner,subject,skill,lessonId:id,itemId:'i1',day,label:'So sánh phân số chỉ theo tử số'});
    await recomputeSkill(db,learner,skill,now);
    return id;
  };
  await add('2026-03-20');
  assert.equal(await local(),undefined);
  const last=await add('2026-03-23');
  const offer=await local();
  assert.ok(offer?.id);
  assert.deepEqual(Object.keys(offer).sort(),['id','left','right']);
  assert.deepEqual(await local(),offer);
  assert.equal(await dueLocalFractionReview(db,grant,new Date('2026-03-26T08:00:00Z')),undefined);
  const [a,b]=offer.left,[c,d]=offer.right;
  assert.deepEqual(gradeLocalFractionReview(offer,a*d,c*b,a*d<c*b?'<':'>'),{correct:true});
  assert.deepEqual(gradeLocalFractionReview(offer,a,c,a<c?'<':'>'),{correct:false});
  assert.equal(gradeLocalFractionReview(offer,String(a*d),c*b,'<'),undefined);
  db.sqlite.prepare("UPDATE attempts SET tutor_evidence='verified' WHERE lesson_id=?").run(last);
  assert.equal(await local(),undefined);
  db.sqlite.prepare("UPDATE attempts SET tutor_evidence='none' WHERE lesson_id=?").run(last);
  db.sqlite.prepare("UPDATE subjects SET source_scope='notebook' WHERE id=?").run(subject);
  assert.equal(await local(),undefined);
  db.sqlite.prepare("UPDATE subjects SET source_scope='supplemental' WHERE id=?").run(subject);
  db.sqlite.prepare("UPDATE guardians SET created_at='2026-03-23T12:00:00.000Z' WHERE learner_id=?").run(learner);
  assert.equal(await local(),undefined);
});
