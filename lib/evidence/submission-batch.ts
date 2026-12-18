import type { EvidenceDb } from './submit.ts';
import { roadmapProgressWrite } from '../roadmap/progress.ts';

type Cell = string | number | null;
const encoder = new TextEncoder();
const bulkBytes = 96 * 1024;

const attemptColumns = 'id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,retry_of,answer,attachment_ids,support,context,status,current_grade_id,day,created_at,stimulus,tutor_evidence';
const gradeColumns = 'id,attempt_id,grader,result,score,feedback,correction,errors,created_at,rubric_scores';

function bulkWrites(db: EvidenceDb, table: string, columns: string, rows: Cell[][], gate: string, identity: string[]) {
  const values = columns.split(',');
  const selectValues = (value: (index: number) => string) => values.map((column, i) => {
    if (column !== 'support') return value(i);
    // A confirmed clue counts like a built-in hint. The receipt lives on the
    // turn; the older tutor_evidence field keeps its historical interpretation.
    // Read the confirmation before this attempt consumes the slot.
    const turns = `FROM tutor_turns t WHERE t.learner_id=${value(2)} AND t.lesson_id=${value(3)}
      AND t.item_id=${value(4)} AND t.after_attempt_id=coalesce(${value(9)},'')`;
    const confirmed = `EXISTS(SELECT 1 ${turns} AND t.confirmed_at IS NOT NULL)`;
    return `CASE WHEN ${value(i)}='none' AND ${confirmed} THEN 'hint1' ELSE ${value(i)} END`;
  }).join(',');
  const writes = [];
  let chunk: string[] = [];
  let bytes = 2;
  const flush = () => {
    if (!chunk.length) return;
    writes.push(db.prepare(`INSERT INTO ${table}(${columns})
      SELECT ${selectValues(i => `json_extract(value,'$[${i}]')`)}
      FROM json_each(?) WHERE ${gate} ORDER BY CAST(key AS INTEGER)`)
      .bind('[' + chunk.join(',') + ']', ...identity));
    chunk = [];
    bytes = 2;
  };
  for (const row of rows) {
    const json = JSON.stringify(row);
    const size = encoder.encode(json).length + 1;
    if (bytes + size > bulkBytes) flush();
    if (size + 2 > bulkBytes) {
      writes.push(db.prepare(`INSERT INTO ${table}(${columns})
        SELECT ${selectValues(i => `?${i+1}`)} WHERE ${gate}`).bind(...row, ...identity));
    } else {
      chunk.push(json);
      bytes += size;
    }
  }
  flush();
  return writes;
}

export function submissionBatch(db: EvidenceDb, plan: {
  insert: ReturnType<EvidenceDb['prepare']>;
  id: string; token: string; learnerId: string; lessonId: string; subjectId: string; clientKey: string; hash: string;
  draft: string | null; revision: number; now: Date; pending: boolean; work: boolean; vision: boolean;
  attempts: Cell[][]; grades: Cell[][]; managed?: boolean; listening?: boolean;
}) {
  const { id, token, learnerId, lessonId, subjectId, clientKey, hash, draft, revision, now, pending, work, vision, attempts, grades } = plan;
  // Both the fresh marker and the full request identity fence side effects in the winning batch.
  const gate = `EXISTS(SELECT 1 FROM ai_apply_guards m JOIN submissions winner ON winner.id=?
    WHERE m.token=? AND winner.learner_id=? AND winner.lesson_id=? AND winner.client_submission_id=? AND winner.request_hash=?)`;
  const identity = [id, token, learnerId, lessonId, clientKey, hash];
  const stamp = now.toISOString();
  const status = pending ? 'deferred' : 'graded';
  const gradedAt = pending ? null : stamp;
  const guard = token + ':verify';
  const target = db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    SELECT ?, CASE WHEN EXISTS(SELECT 1 FROM submissions
      WHERE id=? AND learner_id=? AND lesson_id=? AND client_submission_id=? AND request_hash=?)
    THEN 1 ELSE 0 END WHERE changes()=1`).bind(token, id, learnerId, lessonId, clientKey, hash);
  return [
    plan.insert,
    target,
    ...(draft === null ? [] : [db.prepare(`UPDATE learning_lessons SET draft=?,draft_revision=draft_revision+1,updated=?
      WHERE id=? AND user_id=? AND draft_revision=? AND ${gate}`).bind(draft, stamp, lessonId, learnerId, revision, ...identity)]),
    ...bulkWrites(db, 'attempts', attemptColumns + (plan.listening ? ',listening_plays' : ''), attempts, gate, identity),
    ...bulkWrites(db, 'grades', gradeColumns + (plan.managed ? ',engine_revision' : ''), grades, gate, identity),
    db.prepare(`UPDATE submissions SET status=?,graded_at=? WHERE id=? AND ${gate}`).bind(status, gradedAt, id, ...identity),
    roadmapProgressWrite(db, learnerId, lessonId, now, gate, identity),
    db.prepare(`INSERT INTO submission_skill_work(submission_id,skill_id,learner_id,lesson_id,due_at)
      SELECT DISTINCT a.submission_id,sk.id,a.learner_id,a.lesson_id,unixepoch('now')
      FROM attempts a JOIN json_each(a.skill_ids) keys
      JOIN skills sk ON sk.id=keys.value AND sk.learner_id=a.learner_id AND sk.subject_id=a.subject_id
      WHERE a.submission_id=? AND ${gate}`).bind(id, ...identity),
    ...(work ? [db.prepare(`INSERT INTO assessment_work(
      submission_id,learner_id,lesson_id,subject_id,needs_vision,phase,due_at,handoff_deadline
    ) SELECT ?,?,?,?,?,'handoff',unixepoch('now'),unixepoch('now')+129600 WHERE ${gate}`)
      .bind(id, learnerId, lessonId, subjectId, Number(vision), ...identity)] : []),
    db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?1, CASE WHEN
        EXISTS(SELECT 1 FROM ai_apply_guards WHERE token=?16)
        AND EXISTS(SELECT 1 FROM submissions WHERE id=?2 AND learner_id=?3 AND lesson_id=?4
          AND client_submission_id=?5 AND request_hash=?6 AND status=?7 AND graded_at IS ?8 AND ai_job_id IS NULL)
        AND (?9 IS NULL OR EXISTS(SELECT 1 FROM learning_lessons WHERE id=?4 AND user_id=?3
          AND draft=?9 AND draft_revision=?10+1))
        AND (SELECT count(*) FROM attempts WHERE submission_id=?2)=json_array_length(?11)
        AND NOT EXISTS(SELECT 1 FROM json_each(?11) expected
          LEFT JOIN attempts a ON a.id=json_extract(expected.value,'$[0]')
          LEFT JOIN grades g ON g.id=json_extract(expected.value,'$[4]')
          WHERE a.id IS NULL OR a.submission_id IS NOT ?2 OR a.learner_id IS NOT ?3 OR a.lesson_id IS NOT ?4
            OR a.subject_id IS NOT ?12 OR a.item_id IS NOT json_extract(expected.value,'$[1]')
            OR a.attempt_no IS NOT json_extract(expected.value,'$[2]') OR a.retry_of IS NOT json_extract(expected.value,'$[3]')
            OR a.current_grade_id IS NOT json_extract(expected.value,'$[4]') OR a.status IS NOT json_extract(expected.value,'$[5]')
            OR (a.current_grade_id IS NOT NULL AND (g.id IS NULL OR g.attempt_id IS NOT a.id OR g.grader IS NOT 'auto')))
        AND (SELECT count(*) FROM attempts a JOIN grades g ON g.attempt_id=a.id WHERE a.submission_id=?2)=?13
        AND NOT EXISTS(SELECT 1 FROM attempts a JOIN json_each(a.skill_ids) keys
          JOIN skills sk ON sk.id=keys.value AND sk.learner_id=a.learner_id AND sk.subject_id=a.subject_id
          WHERE a.submission_id=?2 AND NOT EXISTS(SELECT 1 FROM submission_skill_work w
            WHERE w.submission_id=?2 AND w.skill_id=sk.id AND w.learner_id=?3 AND w.lesson_id=?4))
        AND (SELECT count(*) FROM assessment_work WHERE submission_id=?2)=?14
        AND (?14=0 OR EXISTS(SELECT 1 FROM assessment_work WHERE submission_id=?2 AND learner_id=?3 AND lesson_id=?4
          AND subject_id=?12 AND needs_vision=?15 AND phase='handoff'))
      THEN 1 ELSE 0 END WHERE EXISTS(SELECT 1 FROM ai_apply_guards WHERE token=?16)
        OR EXISTS(SELECT 1 FROM submissions WHERE id=?2)`)
      .bind(guard, id, learnerId, lessonId, clientKey, hash, status, gradedAt, draft, revision,
        JSON.stringify(attempts.map(row => [row[0], row[4], row[8], row[9], row[15], row[14]])),
        subjectId, grades.length, Number(work), Number(vision), token),
    db.prepare('DELETE FROM ai_apply_guards WHERE token IN (?,?)').bind(token, guard),
  ];
}
