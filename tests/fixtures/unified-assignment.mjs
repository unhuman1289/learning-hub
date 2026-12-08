// A synthetic notebook and an in-flight wire record shared by the 0049 and 0050 migration chains.
export const learner = 'synthetic-assignment-owner';
export const otherLearner = 'synthetic-assignment-other';
export const subject = 'sub_05400000000000000001';
export const job = 'job_05400000000000000001';
export const lesson = 'les_05400000000000000001';
export const day = '2026-03-29';
export const now = new Date(`${day}T08:00:00Z`);
export const outcomes = '{"subjects":[{"subjectId":"'+subject+'","status":"applied","lessonIds":["'+lesson+'"],"reason":"Ví dụ thử"}]}';

export function seedHistorical(db) {
  const user = db.sqlite.prepare("INSERT INTO user(id,name,email,role,status,updated_at) VALUES(?,'Người thử',?,'learner','active',1)");
  for (const id of [learner, otherLearner]) user.run(id, id+'@example.test');
  db.sqlite.prepare(`INSERT INTO subjects(id,learner_id,title,template,status,goal,created_by,created_at,updated_at)
    VALUES(?,?,'Sổ tổng hợp thử','skill','active','So sánh hai cách tính',?,'t','t')`).run(subject, learner, learner);
  db.sqlite.prepare(`INSERT INTO ai_jobs(id,kind,purpose,trigger,learner_id,subject_id,learning_day,priority,status,dedupe_key,created_at,updated_at,
    expires_at,context_snapshot,result_hash,outcome,runner) VALUES(?,'plan','daily','scheduled',?,?,?,40,'succeeded','fixture:historical','t','t',
    '2099','{"contract":"plan-context/1"}','frozen-result',?,'{"name":"fixture-old"}')`).run(job, learner, subject, day, outcomes);
  db.sqlite.prepare(`INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,draft,draft_revision,origin_job_id)
    VALUES(?,?,?,?, '{"title":"Bài cũ thử"}','t','3','primary','{"i1":{"answer":"Nháp thử"}}',2,?)`).run(lesson, learner, subject, day, job);
}
