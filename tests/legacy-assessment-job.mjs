import { enqueue } from '../lib/ai-jobs/queue.ts';

// Seed historical job links for the existing apply and feedback fixtures. New intake is covered through the product route.
export async function queueSubmission(db, bindings, learnerId, id, now = new Date()) {
  const { results = [] } = await db
    .prepare('SELECT a.status,g.result FROM attempts a LEFT JOIN grades g ON g.id=a.current_grade_id WHERE a.learner_id=? AND a.submission_id=?')
    .bind(learnerId, id)
    .all();
  if (!results.length || (results.every((a) => a.status === 'graded') && results.filter((a) => a.result === 'incorrect').length <= 1)) return null;
  const sub = await db
    .prepare("SELECT l.subject_id,s.ai_job_id,json_extract(l.payload,'$.gradingMode') AS grading_mode FROM submissions s JOIN learning_lessons l ON l.id=s.lesson_id WHERE s.id=? AND s.learner_id=?")
    .bind(id, learnerId)
    .first();
  if (!sub || (sub.grading_mode === 'whole-lesson' && results.every(a => a.status === 'graded'))) return null;
  const job = await enqueue(db, bindings, { learnerId, kind: 'assess', purpose: 'submission', subjectId: sub.subject_id, refId: id }, now);
  // Only link the job; never move a graded submission back to waiting (a replay returns the same job).
  await db.prepare('UPDATE submissions SET ai_job_id=? WHERE id=? AND learner_id=? AND ai_job_id IS NULL').bind(job.id, id, learnerId).run();
  return job;
}
