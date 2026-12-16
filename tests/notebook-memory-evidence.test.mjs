import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryDb } from './d1-adapter.mjs';
import { notebookMemoryEvidenceSql, memoryEvidenceNote, appendMemoryEvidenceNote } from '../lib/subjects/notebook-memory-evidence.ts';

test('recent evidence is counts-only, with exact book scope and current independent finalized grades',()=>{
  const {sqlite}=memoryDb({through:'0092'});
  try {
    sqlite.exec(`INSERT INTO user(id,name,email,role,status,updated_at) VALUES('u','Demo','demo@example.test','learner','active',1);
      INSERT INTO subjects(id,learner_id,title,template,status,created_by,created_at,updated_at)
      VALUES('s','u','Demo','skill','active','u','t','t'),('other','u','Other','skill','active','u','t','t');`);
    function seed(number, { day=number<4?'2026-12-09':'2026-12-15', book='s', result='correct', support='none', retry=1, current=true, submitted='graded', voidItem=false }={}) {
      const lesson='l'+number, sub='sub'+number, a='a'+number, g='g'+number, at=day+'T15:00:00Z';
      sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,slot,kind,package_version)
        VALUES(?,'u',?,'{}',?,'t','extra','review','3')`).run(lesson,book,day);
      sqlite.prepare(`INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at,flag)
        VALUES(?,'i1','u',?,'independent','recall','short','[]',1,1,'seed','plan','{}',?,?)`).run(lesson,book,at,voidItem?'item_void':null);
      sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
        VALUES(?,'u',?,?,'fixture',?,?,?)`).run(sub,lesson,sub,submitted,at,at);
      sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at,tutor_evidence)
        VALUES(?,?,'u',?,'i1',?,'[]','recall',?,'private raw answer',?,'lesson','graded',?,?,?,'none')`).run(a,sub,lesson,book,retry,support,current?g:null,day,at);
      sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
        VALUES(?,?,'ai',?,1,'private rubric text',?)`).run(g,a,result,at);
    }
    for (let i=0;i<6;i++) seed(i,{result:i===4?'partial':i===5?'incorrect':'correct'});
    seed(6,{book:'other'}); seed(7,{support:'hint1'}); seed(8,{retry:2}); seed(9,{current:false});
    seed(10,{day:'2026-11-09'}); seed(11,{result:'ungradable'}); seed(12,{day:'2026-12-17'});
    seed(13,{voidItem:true}); seed(14,{submitted:'grading'});
    const evidence = id=>JSON.parse(sqlite.prepare(`SELECT (${notebookMemoryEvidenceSql}) evidence FROM subjects s WHERE s.id=?`)
      .get('2026-11-17','2026-12-16',id).evidence);
    const first=evidence('s');
    assert.deepEqual(first,['memory-review-v1',6,2,'2026-12-15',4,1,1]);
    const note=memoryEvidenceNote(first);
    assert.equal(note,'Kết quả đến 2026-12-15: 6 câu tự làm lần đầu trong 2 ngày, 4 đúng, 1 đúng một phần, 1 chưa đúng.');
    assert.equal(memoryEvidenceNote(evidence('other')),null);
    sqlite.prepare("UPDATE attempts SET current_grade_id=NULL WHERE id='a5'").run();
    const corrected=evidence('s');
    assert.notDeepEqual(corrected,first);
    assert.equal(memoryEvidenceNote(corrected),null);
    assert.equal(sqlite.prepare('SELECT count(*) n FROM notebook_memory').get().n,0);
  } finally { sqlite.close(); }
});

test('appending tentative evidence preserves the human prefix, refuses duplicates and limits length',()=>{
  const note='Local review, numbers only.';
  assert.equal(appendMemoryEvidenceNote('  Human words\n ',note),'  Human words\n \n\n'+note);
  assert.equal(appendMemoryEvidenceNote('Human\n\n'+note,note),null);
  assert.equal(appendMemoryEvidenceNote('x'.repeat(3999),note),null);
  assert.equal(appendMemoryEvidenceNote('',note),note);
  assert.equal(memoryEvidenceNote(['memory-review-v1',6,1,'2026-12-15',6,0,0]),null);
  assert.equal(memoryEvidenceNote(['memory-review-v1',6,2,'2026-12-15',6,1,0]),null);
});

test('weekly profile uses the previous complete Berlin week across DST', async () => {
  const { berlinDay }=await import('../lib/daily-policy.ts');
  const { previousProfileWeek }=await import('../lib/subjects/notebook-memory-evidence.ts');
  assert.deepEqual(previousProfileWeek(berlinDay(new Date('2026-03-29T22:01:00Z'))),
    {from:'2026-03-23',through:'2026-03-29'});
  assert.deepEqual(previousProfileWeek(berlinDay(new Date('2026-03-29T21:59:00Z'))),
    {from:'2026-03-16',through:'2026-03-22'});
});
