import { randomId, sha256Hex } from '../hash.ts';
import { parseDraft } from '../lesson-v2/actions.ts';
import { recomputeSubmission, recoverEvidenceOnReplay } from '../learner-model/recompute.ts';
import { ApiError } from '../api-error.ts';
import type { Db } from '../subjects/service.ts';
import type { LessonItemAny } from '../contracts/lesson-package-v3.ts';
import type { DraftAnswers, RevealLevel } from '../lesson-v2/actions.ts';
import { berlinDay } from '../daily-policy.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../automation/privacy.ts';
import { gradeExactRevision2 } from './engine-revision-2.ts';
import { autoGrade, autoGradeStructured, dictationDetailIntro, validResponseIds } from './autograde.ts';
import { hasLessonAnswer, parseStructuredAnswer } from '../lesson-v2/answer.ts';
import { evidenceStrength } from './strength.ts';
import { assessmentJoins, assessmentActiveSql, assessmentJobActiveSql, assessmentJobStatusSql, attemptAssessmentSql, missingAssessmentGradeSql, type AssessmentState } from '../ai-jobs/assessment-status.ts';
import { submissionBatch } from './submission-batch.ts';
import { latestAttemptSql } from './attempt-slot.ts';
import { isTransferPilot } from '../ai-jobs/transfer-pilot-cases.ts';
import { gradeTransferWitness, witnessItemSql } from '../ai-jobs/transfer-witness.ts';
import { promptHash } from '../lesson-v2/store.ts';
export type EvidenceDb = Db & { batch(statements: unknown[]): Promise<unknown> };
export type SubmissionInput = { clientSubmissionId: string; draftRevision: number; stage: string | null; itemIds: string[] | null; answers?: DraftAnswers };
const stages = ['retrieval', 'guided', 'independent', 'analyze', 'output', 'check'];
const makeId = randomId;
export function parseSubmission(value: unknown): SubmissionInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ApiError(400, 'Dữ liệu nộp bài không hợp lệ.');
  const x = value as Record<string, unknown>;
  if (
    Object.keys(x).some((k) => !['clientSubmissionId', 'draftRevision', 'stage', 'itemIds', 'answers'].includes(k)) ||
    typeof x.clientSubmissionId !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(x.clientSubmissionId) ||
    !Number.isInteger(x.draftRevision) ||
    (x.draftRevision as number) < 0
  )
    throw new ApiError(400, 'Mã lượt nộp hoặc phiên bản nháp không hợp lệ.');
  if (x.stage !== undefined && x.stage !== null && (typeof x.stage !== 'string' || !stages.includes(x.stage)))
    throw new ApiError(400, 'Giai đoạn không hợp lệ.');
  if (
    x.itemIds !== undefined &&
    x.itemIds !== null &&
    (!Array.isArray(x.itemIds) ||
      !x.itemIds.length ||
      x.itemIds.length > 25 ||
      !x.itemIds.every((id) => typeof id === 'string' && /^i\d{1,2}$/.test(id)) ||
      new Set(x.itemIds).size !== x.itemIds.length)
  )
    throw new ApiError(400, 'Danh sách câu không hợp lệ.');
  return {
    clientSubmissionId: x.clientSubmissionId,
    draftRevision: x.draftRevision as number,
    stage: (x.stage as string) ?? null,
    itemIds: (x.itemIds as string[]) ?? null,
    ...(x.answers === undefined ? {} : { answers: parseDraft({ revision: x.draftRevision, answers: x.answers }).answers }),
  };
}
const requestHash = (input: SubmissionInput) => sha256Hex(JSON.stringify(input));
/**
 * Two-step correction (docs/plan/LOCAL-GRADER.md D21): after a first wrong answer the learner sees where the problem is,
 * not the fixed answer. The correction appears once a retry is still not right or the solution was opened (support=solution).
 */
export function hiddenCorrection(a: Record<string, unknown>, lessonSupport: Record<string, string>) {
  const wrong = a.result === 'incorrect' || a.result === 'partial';
  const revealed = (a.attempt_no as number) > 1 || a.support === 'solution' || lessonSupport[a.item_id as string] === 'solution';
  if (!wrong || revealed) return { correctionHidden: false };
  const feedback = typeof a.feedback === 'string' && a.feedback.startsWith(dictationDetailIntro)
    ? { feedback: 'Nghe lại và kiểm tra phần nghe chưa đúng.' }
    : {};
  return { ...feedback, correction: null, correctionHidden: true };
}
async function readSubmittedLesson(db: Db, learnerId: string, id: string) {
  const row = await db
    .prepare(`SELECT s.id,s.lesson_id,nullif(s.stage,'whole-lesson') AS stage,s.status,s.created_at,s.graded_at,
      l.support,l.draft_revision,l.draft,l.completed_at,${assessmentJobStatusSql} AS job_status,assess_job.trigger AS job_trigger,
      CASE WHEN assess_job.status='succeeded' THEN json_extract(assess_job.outcome,'$.summary') END AS summary
      FROM submissions s JOIN learning_lessons l ON l.id=s.lesson_id AND l.user_id=s.learner_id
      ${assessmentJoins('s', 'l.subject_id')} WHERE s.id=? AND s.learner_id=?`)
    .bind(id, learnerId)
    .first<Record<string, unknown>>();
  if (!row) throw new ApiError(404, 'Không tìm thấy lượt nộp.');
  const { results = [] } = await db
    .prepare(
      `SELECT a.id,a.item_id,a.answer,a.attachment_ids,a.attempt_no,a.retry_of,a.support,a.tutor_evidence,a.status,
 g.result,g.score,g.feedback,g.correction,${attemptAssessmentSql('a')} AS assessment_state,coalesce(${assessmentJobActiveSql},0) AS job_active,
 (SELECT json_object('id',d.id,'status',d.status,'note',d.resolution_note) FROM disputes d WHERE d.attempt_id=a.id ORDER BY d.created_at DESC LIMIT 1) AS dispute
 FROM attempts a JOIN submissions s ON s.id=a.submission_id LEFT JOIN grades g ON g.id=a.current_grade_id
 ${assessmentJoins('s','a.subject_id')} WHERE a.submission_id=? AND a.learner_id=? ORDER BY a.rowid`,
    )
    .bind(id, learnerId)
    .all<Record<string, unknown>>();
  const { support: rawSupport, draft_revision, draft, completed_at, job_trigger, ...submission } = row;
  const support = JSON.parse(String(rawSupport ?? '{}')) as Record<string, string>;
  let aiPending = false;
  const attempts = results.map(({ job_active, ...a }) => {
    aiPending ||= job_active === 1;
    return {
      ...a,
      ...hiddenCorrection(a, support),
      attachmentIds: JSON.parse(a.attachment_ids as string),
      dispute: a.dispute ? (JSON.parse(a.dispute as string) as { id: string; status: string; note: string | null }) : null,
      strength: a.result && (a.tutor_evidence !== 'uncertain' || a.support !== 'none') ? evidenceStrength(a.result as 'correct', a.support as 'none', a.attempt_no as number) : null,
    };
  });
  return {
    draft: JSON.parse(String(draft)) as DraftAnswers,
    completedAt: completed_at as string | null,
    submission: {
      ...submission,
      id: String(row.id),
      created_at: String(row.created_at),
      draftRevision: Number(draft_revision),
      aiPending,
      assessmentState: submissionAssessmentState(results),
      eta: job_trigger === 'deferred' ? 'tomorrow' : 'soon',
      attempts,
    },
  };
}

export async function readSubmission(db: Db, learnerId: string, id: string) {
  return (await readSubmittedLesson(db, learnerId, id)).submission;
}

function submissionAssessmentState(attempts: Record<string, unknown>[]): AssessmentState {
  for (const state of ['grading', 'handoff', 'incomplete'] as const) {
    if (attempts.some(attempt => attempt.assessment_state === state)) return state;
  }
  return 'ready';
}
/** Saved feedback history. A cancelled/pending retry never hides previously graded submissions. */
export async function readLessonSubmissions(db:Db,learnerId:string,lessonId:string){
 const owner=await db.prepare("SELECT id,support FROM learning_lessons WHERE id=? AND user_id=? AND package_version IN ('2','3')").bind(lessonId,learnerId).first<{id:string;support:string|null}>();
 if(!owner)throw new ApiError(404,'Không tìm thấy bài.');
 const support=JSON.parse(owner.support??'{}') as Record<string,string>;
 const {results:rows=[]}=await db.prepare(`SELECT s.id,nullif(s.stage,'whole-lesson') AS stage,s.status,s.created_at,${assessmentJobStatusSql} AS job_status,CASE WHEN assess_job.status='succeeded' THEN json_extract(assess_job.outcome,'$.summary') END AS summary FROM submissions s JOIN learning_lessons l ON l.id=s.lesson_id ${assessmentJoins('s','l.subject_id')} WHERE s.lesson_id=? AND s.learner_id=? AND (s.id IN (SELECT id FROM submissions WHERE lesson_id=s.lesson_id AND learner_id=s.learner_id ORDER BY created_at DESC,rowid DESC LIMIT 30) OR EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=s.id AND (SELECT count(*) FROM attempts b WHERE b.lesson_id=a.lesson_id AND b.item_id=a.item_id AND b.attempt_no>a.attempt_no)<2) OR EXISTS(SELECT 1 FROM attempts a WHERE a.submission_id=s.id AND a.current_grade_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM attempts b WHERE b.lesson_id=a.lesson_id AND b.item_id=a.item_id AND b.current_grade_id IS NOT NULL AND b.attempt_no>a.attempt_no))) ORDER BY s.created_at DESC,s.rowid DESC`).bind(lessonId,learnerId).all<Record<string,unknown>>();
 if(!rows.length)return [];
 const {results:attempts=[]}=await db.prepare(`SELECT a.submission_id,a.id,a.item_id,a.answer,a.attachment_ids,a.attempt_no,a.support,a.tutor_evidence,a.status,g.result,g.score,g.feedback,g.correction,${attemptAssessmentSql('a')} AS assessment_state,
 (SELECT json_object('id',d.id,'status',d.status,'note',d.resolution_note) FROM disputes d WHERE d.attempt_id=a.id ORDER BY d.created_at DESC LIMIT 1) AS dispute
 FROM attempts a JOIN submissions s ON s.id=a.submission_id LEFT JOIN grades g ON g.id=a.current_grade_id ${assessmentJoins('s','a.subject_id')} WHERE a.lesson_id=? AND a.learner_id=? AND a.submission_id IN (SELECT value FROM json_each(?)) ORDER BY a.rowid`).bind(lessonId,learnerId,JSON.stringify(rows.map(r=>r.id))).all<Record<string,unknown>>();
 return rows.map(row=>{
 const entries = attempts.filter(a=>a.submission_id===row.id);
 return {...row,id:String(row.id),assessmentState:submissionAssessmentState(entries),attempts:entries.map(a=>({...a,...hiddenCorrection(a,support),attachmentIds:JSON.parse(String(a.attachment_ids)),dispute:a.dispute?JSON.parse(String(a.dispute)):null}))};
 });
}
type SavedKey = { id: string; lesson_id: string; request_hash: string };
type LatestAttempt = {
  item_id: string; id: string; attempt_no: number; answer: string; attachment_ids: string;
  status: string; support: string; result: string | null; has_correction: number | null;
  current_grade_id: string | null; assessment_state: AssessmentState; prior_gradable_witness: number;
};
type ItemKey = { item_id: string; stage: string };
type ItemPayload = { item_id: string; payload: string; skill_ids: string; activity: string };

const revisionConflict = () => new ApiError(409, 'Nháp đã thay đổi. Lưu lại nháp trước khi nộp.', 'revision_conflict');
const differentSubmission = () => new ApiError(409, 'Có lượt nộp khác vừa ghi. Tải kết quả trước khi thử lại.', 'submission_conflict');
const completedConflict = () => new ApiError(409, 'Bỏ dấu đã học trước khi nộp sửa lại.', 'lesson_completed');
const gradingConflict = () => new ApiError(409, 'Lượt trước đang chờ chấm.', 'assessment_pending');
const rateLimited = () => new ApiError(429, 'Bạn vừa nộp nhiều lần. Thử lại sau một phút.', 'submission_rate_limit');

function findSaved(db: Db, learnerId: string, key: string) {
  return db.prepare('SELECT id,lesson_id,request_hash FROM submissions WHERE learner_id=? AND client_submission_id=?')
    .bind(learnerId, key).first<SavedKey>();
}

const pendingLessonSql = (lesson: string, learner: string) => `EXISTS(
  SELECT 1 FROM lesson_items i JOIN attempts a ON a.id=(${latestAttemptSql('i.item_id', 'i.lesson_id', 'i.learner_id')})
  JOIN submissions s ON s.id=a.submission_id ${assessmentJoins('s','a.subject_id')}
  WHERE i.lesson_id=${lesson} AND i.learner_id=${learner}
    AND ${missingAssessmentGradeSql('a')} AND ${assessmentActiveSql('s')}
)`;

async function readItemPayloads(db: Db, lessonId: string, learnerId: string, ids: string[]) {
  if (!ids.length) return [];
  const query = `FROM json_each(?) keys CROSS JOIN lesson_items i
     ON i.lesson_id=? AND i.item_id=keys.value AND i.learner_id=?`;
  const bytesSql = 'length(CAST(i.payload AS BLOB))+length(CAST(i.skill_ids AS BLOB))+length(CAST(i.activity AS BLOB))';
  const keys = JSON.stringify(ids);
  const size = await db.prepare(`SELECT sum(${bytesSql}) AS bytes ${query}`)
    .bind(keys, lessonId, learnerId).first<{ bytes: number | null }>();
  const select = 'SELECT i.item_id,i.payload,i.skill_ids,i.activity';
  if ((size?.bytes ?? 0) <= 128 * 1024) {
    const { results = [] } = await db.prepare(`${select} ${query} ORDER BY CAST(keys.key AS INTEGER)`)
      .bind(keys, lessonId, learnerId).all<ItemPayload>();
    return results;
  }
  // An oversized legacy item still follows the saved-pack grading contract.
  const chunks: string[][] = [];
  const { results: sizes = [] } = await db.prepare(`SELECT i.item_id,${bytesSql} AS bytes
    ${query} ORDER BY CAST(keys.key AS INTEGER)`).bind(keys, lessonId, learnerId).all<{ item_id: string; bytes: number }>();
  let chunk: string[] = [];
  let bytes = 0;
  for (const row of sizes) {
    if (chunk.length && bytes + row.bytes > 128 * 1024) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(row.item_id);
    bytes += row.bytes;
  }
  if (chunk.length) chunks.push(chunk);
  const results: ItemPayload[] = [];
  for (const ids of chunks) {
    const page = await db.prepare(`${select} ${query} ORDER BY CAST(keys.key AS INTEGER)`)
      .bind(JSON.stringify(ids), lessonId, learnerId).all<ItemPayload>();
    results.push(...(page.results ?? []));
  }
  return results;
}

export async function submitLesson(db: EvidenceDb, learnerId: string, lessonId: string, input: SubmissionInput, now = new Date(),
  postCommitDb = db, prepareNextDay?: (createdAt: string) => Promise<void>) {
  const hash = await requestHash(input);
  const respond = async (saved: SavedKey, replayed: boolean) => {
    if (saved.lesson_id !== lessonId || saved.request_hash !== hash)
      throw new ApiError(409, 'Mã lượt nộp đã dùng với dữ liệu khác.', 'submission_conflict');
    const { submission, draft, completedAt } = await readSubmittedLesson(db, learnerId, saved.id);
    const response = { ...submission, replayed, draft, completedAt };
    await prepareNextDay?.(submission.created_at);
    try {
      if (replayed) await recoverEvidenceOnReplay(postCommitDb, learnerId, saved.id, now);
      await recomputeSubmission(postCommitDb, learnerId, saved.id, now);
      return response;
    } catch {
      console.error('Submission saved; skill recompute did not finish.', { submissionId: saved.id });
      return { ...response, evidencePending: true as const };
    }
  };
  const existing = await findSaved(db, learnerId, input.clientSubmissionId);
  if (existing) return respond(existing, true);

  const since = new Date(now.getTime() - 60000).toISOString();
  const wholeLesson = input.stage == null && input.itemIds == null;
  const [lesson, { results: all = [] }] = await Promise.all([
    db.prepare(`SELECT l.subject_id,json_extract(l.payload,'$.gradingMode') AS grading_mode,l.draft,l.draft_revision,
      coalesce(json_extract(l.payload,'$.engineRevision'),1) AS engine_revision,
      l.support,l.listen_log,l.kind,l.completed_at,s.sensitivity,
      json_extract(l.payload,'$.listeningRevision') AS listening_revision,
      json_extract(j.outcome,'$.errorRevisit.transferFamily') AS transfer_family,
      CASE WHEN json_extract(j.outcome,'$.errorRevisit.evidencePolicy')='transfer_item'
        THEN json_extract(j.outcome,'$.errorRevisit.itemId') END AS transfer_item,
      (SELECT item.prompt_hash FROM lesson_items item WHERE item.lesson_id=l.id
        AND item.item_id=json_extract(j.outcome,'$.errorRevisit.itemId')
        AND item.learner_id=l.user_id AND item.subject_id=l.subject_id
        AND ${witnessItemSql('l', 'j', 'item')}) AS witness_hash,
      EXISTS(SELECT 1 FROM goal_assignments g WHERE g.lesson_id=l.id AND g.learner_id=l.user_id
        AND g.subject_id=l.subject_id AND g.job_id=l.origin_job_id) AS goal_assignment,
      (SELECT json_type(preferences,'$.replaceAudioWithText') FROM learner_settings WHERE user_id=l.user_id) AS text_preference,
      (SELECT count(*) FROM submissions WHERE learner_id=l.user_id AND created_at>?) AS recent
      FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
      LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=l.user_id AND j.subject_id=l.subject_id AND json_valid(j.outcome)
      WHERE l.id=? AND l.user_id=? AND l.package_version IN ('2','3')`)
      .bind(since, lessonId, learnerId).first<{
        listening_revision: 1 | null; engine_revision: 1 | 2; subject_id: string; grading_mode: string | null; draft: string; draft_revision: number; support: string;
        listen_log: string; text_preference: string | null; kind: string; completed_at: string | null;
        sensitivity: 'normal' | 'clinical' | 'child_dev'; recent: number; goal_assignment: number;
        transfer_family: string | undefined; transfer_item: string | null; witness_hash: string | null;
      }>(),
    db.prepare('SELECT item_id,stage FROM lesson_items WHERE lesson_id=? AND learner_id=? ORDER BY item_id')
      .bind(lessonId, learnerId).all<ItemKey>(),
  ]);
  if (!lesson) throw new ApiError(404, 'Không tìm thấy bài.');
  // A concurrent request with this key may have committed between the first read and preflight.
  if (lesson.completed_at || lesson.draft_revision !== input.draftRevision || lesson.recent >= 30) {
    const saved = await findSaved(db, learnerId, input.clientSubmissionId);
    if (saved) return respond(saved, true);
    if (lesson.completed_at) throw completedConflict();
    if (lesson.draft_revision !== input.draftRevision) throw revisionConflict();
    throw rateLimited();
  }
  if (!wholeLesson && lesson.grading_mode === 'whole-lesson') throw new ApiError(400, 'Bài này cần nộp cả lượt ở cuối bài.');
  let selected = all.filter(row => (!input.stage || row.stage === input.stage) && (!input.itemIds || input.itemIds.includes(row.item_id)));
  if (!selected.length || (input.itemIds && selected.length !== input.itemIds.length))
    throw new ApiError(400, 'Câu không thuộc bài hoặc giai đoạn này.');
  const itemKeys = new Set(all.map(row => row.item_id));
  if (input.answers && Object.keys(input.answers).some(item => !itemKeys.has(item)))
    throw new ApiError(400, 'Nháp có câu không thuộc bài này.');
  const selectedKeys = JSON.stringify(selected.map(row => row.item_id));
  const { results: latest = [] } = await db.prepare(`SELECT a.item_id,a.id,a.attempt_no,a.answer,a.attachment_ids,a.status,
      a.support,a.current_grade_id,g.result,g.correction<>'' AS has_correction,
      CASE WHEN a.item_id=?4 THEN EXISTS(
        SELECT 1 FROM attempts prior JOIN grades prior_grade ON prior_grade.id=prior.current_grade_id
          AND prior_grade.attempt_id=prior.id
        WHERE prior.lesson_id=a.lesson_id AND prior.item_id=a.item_id AND prior.learner_id=a.learner_id
          AND prior.subject_id=a.subject_id AND prior.status='graded' AND prior_grade.grader='auto'
          AND prior_grade.superseded_by IS NULL AND prior_grade.result IN ('correct','partial','incorrect')
          AND json_array_length(prior_grade.rubric_scores)=2
      ) ELSE 0 END AS prior_gradable_witness,
      ${attemptAssessmentSql('a')} AS assessment_state
      FROM json_each(?1) keys CROSS JOIN attempts a ON a.id=(${latestAttemptSql('keys.value', '?2', '?3')})
      JOIN submissions s ON s.id=a.submission_id LEFT JOIN grades g ON g.id=a.current_grade_id
      ${assessmentJoins('s','a.subject_id')}`).bind(selectedKeys, lessonId, learnerId, lesson.transfer_item).all<LatestAttempt>();
  const previousByItem = new Map(latest.map(attempt => [attempt.item_id, attempt]));
  const draft = input.answers ?? JSON.parse(lesson.draft) as DraftAnswers;
  const support = JSON.parse(lesson.support) as Record<string, RevealLevel>;
  const plays = JSON.parse(lesson.listen_log) as Record<string, number>;
  if (wholeLesson) {
    if (lesson.goal_assignment===1 && selected.some(({item_id})=>!previousByItem.has(item_id) &&
      support[item_id]!=='solution' && !draft[item_id]?.answer?.trim() && !draft[item_id]?.attachmentIds?.length))
      throw new ApiError(400,'Hãy làm các câu còn lại trước khi nộp bài.');
    if (latest.some(attempt => attempt.assessment_state === 'grading' || attempt.assessment_state === 'handoff')) {
      const saved = await findSaved(db, learnerId, input.clientSubmissionId);
      if (saved) return respond(saved, true);
      throw gradingConflict();
    }
    selected = selected.filter(row => {
      const previous = previousByItem.get(row.item_id);
      // Revealing the solution records exposure without editing a saved answer.
      return !previous || previous.assessment_state === 'incomplete' || (draft[row.item_id]?.answer ?? '') !== previous.answer ||
        JSON.stringify(draft[row.item_id]?.attachmentIds ?? []) !== previous.attachment_ids;
    });
    if (!selected.length) {
      const saved = await findSaved(db, learnerId, input.clientSubmissionId);
      if (saved) return respond(saved, true);
      throw new ApiError(400, 'Chưa có câu mới hoặc câu đã sửa để nộp.');
    }
  }

  const payloadIds = selected.filter(({ item_id }) => !wholeLesson
    || support[item_id] === 'solution' || (draft[item_id]?.answer ?? '').trim() || draft[item_id]?.attachmentIds?.length)
    .map(row => row.item_id);
  const id = makeId('subm_'), stamp = now.toISOString(), day = berlinDay(now);
  const attachmentIds = payloadIds.flatMap(item => draft[item]?.attachmentIds ?? []);
  const [payloads, photoQuery] = await Promise.all([
    readItemPayloads(db, lessonId, learnerId, payloadIds),
    attachmentIds.length
      ? db.prepare('SELECT id FROM attachments WHERE learner_id=? AND deleted_at IS NULL AND expires_at>? AND id IN (SELECT value FROM json_each(?))')
        .bind(learnerId, stamp, JSON.stringify(attachmentIds)).all<{ id: string }>()
      : { results: [] },
  ]);
  if (payloads.length !== payloadIds.length) throw differentSubmission();
  const ownedPhotos = new Set(photoQuery.results?.map(photo => photo.id));
  let pending = false, vision = false, incorrect = 0;
  const attempts = [], grades = [];
  for (const row of payloads) {
    const item = JSON.parse(row.payload) as LessonItemAny,
      answer = draft[row.item_id]?.answer ?? '',
      photos = draft[row.item_id]?.attachmentIds ?? [];
    // Existing receipts have already returned above. Check only newly submitted
    // answers, before writing any part of the batch. Drafts remain editable.
    if (answer.trim() && (item.key?.type === 'match' || item.key?.type === 'order') &&
        !validResponseIds(item.key, answer, parseStructuredAnswer(answer))) {
      throw new ApiError(400, item.key.type === 'match'
        ? 'Kiểm tra lại các cặp. Mỗi mục chỉ dùng một lần.'
        : 'Kiểm tra lại thứ tự. Mỗi bước chỉ dùng một lần.', 'invalid_response_ids');
    }
    const answered = hasLessonAnswer(item.input, answer, item.input === 'code' ? item.starter : undefined);
    const skip = wholeLesson && support[row.item_id] === 'solution' && (item.input === 'short' || !answered);
    // Blank questions stay unanswered; their omission must not prevent submitting the rest.
    if (wholeLesson && !answered && !photos.length && !skip) continue;
    if (!skip && !(wholeLesson ? answered : hasLessonAnswer(item.input, answer)) && !photos.length) throw new ApiError(400, `Chưa có bài làm cho câu ${row.item_id}.`);
    if (item.attachment === 'required' && !photos.length) throw new ApiError(400, `Câu ${row.item_id} cần ảnh bài làm.`);
    if (item.attachment === 'none' && photos.length) throw new ApiError(400, `Câu ${row.item_id} không nhận ảnh.`);
    if (containsContactDetails(answer) || containsPossibleClinicalIdentifier(answer, lesson.sensitivity))
      throw new ApiError(400, 'Bài làm có thể chứa thông tin định danh. Hãy dùng ví dụ giả lập.');
    if (photos.some(photo => !ownedPhotos.has(photo))) throw new ApiError(400, 'Ảnh không thuộc người học hoặc đã hết hạn.');
    const previous = previousByItem.get(row.item_id);
    // Only a correction actually shown (or a manually revealed solution) counts as solution support.
    const shownCorrection = previous?.has_correction && previous.result !== 'correct' && !hiddenCorrection(previous, support).correctionHidden;
    const itemSupport = shownCorrection ? 'solution' : (support[row.item_id] ?? 'none');
    const sealedListening = lesson.listening_revision === 1 && !!item.audio;
    const textSupport = (sealedListening || lesson.goal_assignment === 1) && (itemSupport === 'hint2' || itemSupport === 'solution');
    const stimulus = item.audio && !textSupport && lesson.text_preference !== 'true' && plays[row.item_id] > 0 ? 'audio' : 'text';
    const attemptId = makeId('att_'),
      gradeId = makeId('gr_'),
      number = (previous?.attempt_no ?? 0) + 1;
    const key = item.key;
    const witness = row.item_id === lesson.transfer_item;
    const family = witness && lesson.witness_hash && isTransferPilot(lesson.transfer_family) &&
      await promptHash(item.prompt) === lesson.witness_hash ? lesson.transfer_family : undefined;
    const transferGrade = witness ? gradeTransferWitness(family, item.prompt, answer) : null;
    const grade = transferGrade ?? (skip ? { result: lesson.engine_revision === 2 ? 'ungradable' : 'incorrect', score: 0, feedback: 'Đã xem đáp án.' } : !photos.length && key && answer.trim()
      ? lesson.engine_revision === 2 ? gradeExactRevision2(key, answer)
      : key.type === 'choice' || key.type === 'numeric' || key.type === 'text' || key.type === 'dictation'
        ? autoGrade(key, answer, item.audio?.lang, number > 1 || itemSupport === 'solution') : autoGradeStructured(key, answer)
      : null);
    if (!grade) pending = true;
    vision ||= photos.length > 0;
    attempts.push([
      attemptId, id, learnerId, lessonId, row.item_id, lesson.subject_id, row.skill_ids, row.activity,
      number, previous?.id ?? null, answer, JSON.stringify(photos), itemSupport,
      lesson.kind === 'review' ? 'review' : 'lesson', grade ? 'graded' : 'pending',
      grade ? gradeId : null, day, stamp, stimulus, 'none',
      ...(lesson.listening_revision === 1 ? [sealedListening ? plays[row.item_id] ?? 0 : null] : []),
    ]);
    if (grade) {
      const choiceAnswer = item.input === 'choice' ? answer.trim() : '';
      const decoded = parseStructuredAnswer(choiceAnswer);
      const chosen = Array.isArray(decoded) ? decoded : [typeof decoded === 'string' ? decoded : choiceAnswer];
      const labels =
        grade.result === 'incorrect'
          ? (item.choices ?? [])
              .filter((c) => c.errorLabel && chosen.includes(c.id))
              .map((c) => ({ skillId: item.skills[0], label: c.errorLabel, category: 'unknown', evidence: answer.slice(0, 200) }))
          : [];
      incorrect += Number(!witness && grade.result === 'incorrect' && item.key?.type !== 'dictation');
      const correction = !transferGrade || (transferGrade.correctionAllowed &&
        (grade.result === 'correct' || previous?.prior_gradable_witness)) ? item.solution : '';
      grades.push([gradeId, attemptId, 'auto', grade.result, grade.score, grade.feedback, correction,
        JSON.stringify(labels), stamp, JSON.stringify(transferGrade?.rubricScores ?? []), ...(lesson.engine_revision === 2 ? [2] : [])]);
    }
  }

  // Check attempt identities as well as the draft. Stage-only calls can submit without changing the draft revision.
  const versions = JSON.stringify(selected.map(({ item_id }) => {
    const previous = previousByItem.get(item_id);
    return [item_id, previous?.id ?? null, previous?.current_grade_id ?? null, previous?.status ?? null];
  }));
  const needsAssessment = pending || (lesson.grading_mode !== 'whole-lesson' && incorrect >= 2);
  const managed = lesson.engine_revision === 2;
  const insert = db.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at,skill_recovery_seeded${managed ? ',engine_revision' : ''})
    SELECT ?1,?2,?3,?4,?5,?6,'grading',?7,1${managed ? ',2' : ''}
    WHERE EXISTS(SELECT 1 FROM learning_lessons WHERE id=?3 AND user_id=?2 AND draft_revision=?8
      AND support=?9 AND listen_log=?10 AND completed_at IS NULL
      AND (SELECT json_type(preferences,'$.replaceAudioWithText') FROM learner_settings WHERE user_id=?2) IS ?11)
    AND (SELECT count(*) FROM submissions WHERE learner_id=?2 AND created_at>?12)<30
    AND (?13=0 OR NOT ${pendingLessonSql('?3', '?2')})
    AND NOT EXISTS(SELECT 1 FROM assessment_rollback_fence WHERE id=1)
    AND NOT EXISTS(SELECT 1 FROM json_each(?14) expected
      LEFT JOIN attempts a ON a.id=(${latestAttemptSql("json_extract(expected.value,'$[0]')", '?3', '?2')})
      WHERE a.id IS NOT json_extract(expected.value,'$[1]') OR a.current_grade_id IS NOT json_extract(expected.value,'$[2]')
        OR a.status IS NOT json_extract(expected.value,'$[3]'))
    ON CONFLICT(learner_id,client_submission_id) DO NOTHING`)
    .bind(id, learnerId, lessonId, wholeLesson ? 'whole-lesson' : input.stage, input.clientSubmissionId,
      hash, stamp, input.draftRevision, lesson.support, lesson.listen_log, lesson.text_preference, since, Number(wholeLesson), versions);
  let commitError: unknown;
  try {
    await db.batch(submissionBatch(db, {
      insert, id, token: makeId('submit_'), learnerId, lessonId, subjectId: lesson.subject_id,
      clientKey: input.clientSubmissionId, hash, draft: input.answers ? JSON.stringify(draft) : null,
      revision: input.draftRevision, now, pending, vision, attempts, grades, managed,
      work: needsAssessment, listening: lesson.listening_revision === 1,
    }));
  } catch (error) {
    commitError = error;
  }
  const saved = await findSaved(db, learnerId, input.clientSubmissionId);
  if (saved) return respond(saved, saved.id !== id || commitError !== undefined);
  if (commitError) throw commitError;
  const current = await db.prepare(`SELECT draft_revision,completed_at,support,listen_log,
    (SELECT count(*) FROM submissions WHERE learner_id=?2 AND created_at>?3) AS recent,
    EXISTS(SELECT 1 FROM assessment_rollback_fence WHERE id=1) AS rollback_frozen,
    ${pendingLessonSql('?1', '?2')} AS pending
    FROM learning_lessons WHERE id=?1 AND user_id=?2`).bind(lessonId, learnerId, since)
    .first<{ draft_revision: number; completed_at: string | null; support: string; listen_log: string; recent: number; pending: number; rollback_frozen: number }>();
  if (current?.completed_at) throw completedConflict();
  if (current?.draft_revision !== input.draftRevision || current.support !== lesson.support || current.listen_log !== lesson.listen_log)
    throw revisionConflict();
  if (current.recent >= 30) throw rateLimited();
  if (wholeLesson && current.pending) throw gradingConflict();
  if (current.rollback_frozen)
    throw new ApiError(503, 'Đang tạm dừng nhận lượt nộp mới. Bài trên máy này vẫn còn.');
  throw differentSubmission();
}

/** Key, revision and retry gates must come from the same database snapshot. */
export async function reconcileLessonSubmission(db: Db, learnerId: string, lessonId: string, key: string) {
  const row = await db.prepare(`
    SELECT l.draft_revision, l.draft, l.completed_at,
      s.id AS submission_id, s.lesson_id AS submitted_lesson, s.request_hash,
      ${pendingLessonSql('?2', '?3')} AS grading_pending
    FROM learning_lessons l
    LEFT JOIN submissions s ON s.learner_id=l.user_id AND s.client_submission_id=?1
    WHERE l.id=?2 AND l.user_id=?3 AND l.package_version IN ('2','3')
  `).bind(key, lessonId, learnerId).first<{
    draft_revision: number; draft: string; completed_at: string | null;
    submission_id: string | null; submitted_lesson: string | null; request_hash: string | null; grading_pending: number;
  }>();
  if (!row) throw new ApiError(404, 'Không tìm thấy bài.');
  const found = row.submitted_lesson === lessonId ? row.submission_id : null;
  const submission = found ? { ...await readSubmission(db, learnerId, found), replayed: true } : null;
  return {
    draftRevision: row.draft_revision,
    draft: JSON.parse(row.draft),
    completedAt: row.completed_at,
    gradingPending: !!row.grading_pending,
    keyConflict: !!row.submission_id && !found,
    requestHash: found ? row.request_hash : null,
    aiPending: submission?.aiPending ?? false,
    assessmentState: submission?.assessmentState ?? null,
    eta: submission?.eta ?? null,
    submission,
  };
}
