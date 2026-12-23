import type { EvidenceDb } from '../../evidence/submit.ts';
import type { AssessContext, AssessResult } from '../../contracts/ai-common.ts';
import { itemIssues } from '../../lesson-v2/validate.ts';
import { lessonItem } from '../../contracts/lesson-items.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../../automation/privacy.ts';
import type { Job } from '../context/common.ts';
import {roadmapProgressWrite} from '../../roadmap/progress.ts';
import { prepareJobStates } from '../../learner-model/job-state.ts';
import type { ValidationIssue } from './plan.ts';
import { checkGradeEvidence } from './evidence.ts';
import { storedRubricScores, rubricIssues } from './rubric.ts';
import { goalWriteItems } from '../goal-language-evidence.ts';
import { latestPendingAttemptSql, mustUseLatestAssessmentSql } from '../assessment-status.ts';
import { engineRevision2Model, hasRevision2Evidence } from '../../evidence/engine-revision-2.ts';
import { matchRubricScores } from './rubric.ts';
import { promptHash } from '../../lesson-v2/store.ts';
export async function prepareAssess(db: EvidenceDb, job: Job, context: AssessContext, result: AssessResult, token: string, now: Date) {
  const errors: ValidationIssue[] = [],
    statements: ReturnType<EvidenceDb['prepare']>[] = [],
    gradeWrites: ReturnType<EvidenceDb['prepare']>[] = [],
    gradeIds: string[] = [],
    skillIds = new Set<string>();
  const issue = (path: string, code: string, message: string) => errors.push({ path, code, message });
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  let checks = 0;
  const original = await db
    .prepare(`SELECT payload,EXISTS(SELECT 1 FROM submissions s
      WHERE s.id=?3 AND s.learner_id=?2 AND s.lesson_id=l.id
        AND (${mustUseLatestAssessmentSql('s','l.subject_id','?1')})) AS legacy_adopted,
      EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=l.origin_job_id
        AND j.learner_id=l.user_id AND j.subject_id=l.subject_id AND json_valid(j.outcome)
        AND json_extract(j.outcome,'$.errorRevisit.evidencePolicy')='transfer_item') AS transfer_pilot
      FROM learning_lessons l WHERE id=?4 AND user_id=?2`)
    .bind(job.id, job.learner_id, job.ref_id, context.lesson.lessonId)
    .first<{ payload: string; legacy_adopted: number; transfer_pilot: number }>();
  const transferPilot = !!original!.transfer_pilot;
  if (transferPilot) result = {...result,diagnosis:[],masteryProposals:[],reviewProposals:[],errorPatternUpdates:[]};
  const appended = JSON.parse(original!.payload), checkIds = new Set<string>();
  const managed = appended.engineRevision === 2;
  const listening = appended.listeningRevision === 1;
  if (managed !== (context.engineRevision === 2) || appended.listeningRevision !== context.listeningRevision ||
      (managed && (context.issuedStimulus === undefined || result.usage.model !== engineRevision2Model))) {
    issue('/grades','schema','Lượt chấm cần đúng phiên bản đã giao.');
  }
  if (managed) {
    // Assessment uses the immutable answer and criteria. No model-authored changes to the lesson.
    result = {
      ...result, grades: result.grades.map(g => ({...g, checkItem:null})),
      diagnosis:[], masteryProposals:[], reviewProposals:[], errorPatternUpdates:[],
    };
  }
  const writeItems = await goalWriteItems(db, job.learner_id, context.subject.subjectId, context.lesson.lessonId);
  const latestOnly = !!original!.legacy_adopted;
  const liveAnswers = new Map<string, string>();
  let changed = false;
  if (latestOnly && context.attempts.length) {
    const { results: latest = [] } = await db.prepare(`SELECT a.id,a.answer FROM attempts a
      WHERE a.id IN (SELECT value FROM json_each(?)) AND a.learner_id=? AND a.submission_id=?
        AND (${latestPendingAttemptSql('a')})`)
      .bind(JSON.stringify(context.attempts.map(a=>a.attemptId)), job.learner_id, job.ref_id).all<{id:string;answer:string}>();
    for (const row of latest) liveAnswers.set(row.id, row.answer);
    const obsolete = new Set(context.attempts.filter(a=>!liveAnswers.has(a.attemptId)).map(a=>a.attemptId));
    changed = obsolete.size > 0;
    if (changed) {
      const current = context.attempts.filter(a=>!obsolete.has(a.attemptId));
      const skills = new Set(current.flatMap(a=>a.skills));
      context = { ...context, attempts: current };
      result = {
        ...result,
        grades: result.grades.filter(g=>!obsolete.has(g.attemptId)),
        diagnosis: result.diagnosis.filter(d=>!obsolete.has(d.attemptId)),
        masteryProposals: result.masteryProposals.filter(p=>!p.evidenceAttemptIds.some(id=>obsolete.has(id))),
        errorPatternUpdates: result.errorPatternUpdates.filter(p=>!p.evidenceAttemptIds.some(id=>obsolete.has(id))),
        reviewProposals: result.reviewProposals.filter(p=>skills.has(p.skillId)),
      };
    }
  }
  const all = context.attempts, open = all.filter(a=>!a.autoGrade), seen = new Set<string>();
  if (result.recheckDecision || job.purpose === 'recheck')
    issue('/recheckDecision', 'unknown_reference', 'Luồng phản đối/chấm lại được triển khai ở H6; không sửa grade hiện tại bằng job submission.');
  for (const [index, proposed] of result.grades.entries()) {
    let g = proposed;
    const path = '/grades/' + index,
      a = all.find((x) => x.attemptId === g.attemptId);
    if (!a || seen.has(g.attemptId)) {
      issue(path, 'unknown_reference', 'Câu không thuộc ngữ cảnh hoặc bị chấm hai lần.');
      continue;
    }
    seen.add(a.attemptId);
    for (const sk of a.skills) skillIds.add(sk);
    if (a.autoGrade) {
      issue(path, 'auto_grade_locked', 'Không sửa điểm chấm tự động.');
      continue;
    }
    let answer = liveAnswers.get(a.attemptId);
    if (!latestOnly) {
      const current = await db
        .prepare('SELECT status,current_grade_id,answer FROM attempts WHERE id=? AND learner_id=?')
        .bind(a.attemptId, job.learner_id)
        .first<{status:string;current_grade_id:string|null;answer:string}>();
      if (current?.status === 'pending' && !current.current_grade_id) answer = current.answer;
    }
    if (answer === undefined) {
      issue(path, 'unknown_reference', 'Câu đã thay đổi hoặc không còn chờ chấm.');
      continue;
    }
    if (
      containsContactDetails(g.feedback + '\n' + g.correction) ||
      containsPossibleClinicalIdentifier(g.feedback + '\n' + g.correction, context.subject.sensitivity)
    )
      issue(path, 'privacy', 'Lời phê có thể chứa định danh.');
    const solutionSeen = !managed && appended.gradingMode === 'whole-lesson' && a.support === 'solution';
    const privateErrorText = (label: string, evidence: string) =>
      [label, evidence, label + ' ' + evidence].some(text =>
        containsContactDetails(text) || containsPossibleClinicalIdentifier(text, context.subject.sensitivity));
    if (managed) {
      const matches = matchRubricScores(g, a);
      if (g.result === 'ungradable' || matches?.some(({score}) =>
        !hasRevision2Evidence(score.quote, a.answer) || !hasRevision2Evidence(score.quote, answer))) {
        g = {...g, result:'ungradable', score:0, rubricScores:[], feedback:'Chưa đủ bằng chứng trong câu trả lời để chấm.', correction:''};
      }
      // Use the server-derived result. Optional diagnoses cannot invalidate a sound grade.
      const missed = matches?.filter(({score,max}) => score.points < max) ?? [];
      g.errors = !listening && (g.result === 'partial' || g.result === 'incorrect')
        ? g.errors.map(e => ({...e, evidence:e.evidence.trim()})).filter(e =>
            e.category !== 'extra' && a.skills.includes(e.skillId) &&
            missed.some(({score}) => {
              const skill = a.rubric?.find(r => r.criterion === score.criterion)?.skill;
              const linked = skill ? skill === e.skillId : a.skills.length === 1;
              return linked && !!score.quote && hasRevision2Evidence(e.evidence, score.quote);
            }) &&
            (!e.patternId || context.openErrorPatterns.some(p => p.patternId === e.patternId && p.skillId === e.skillId)) &&
            hasRevision2Evidence(e.evidence, a.answer) && hasRevision2Evidence(e.evidence, answer) &&
            !privateErrorText(e.label, e.evidence))
        : [];
      result.grades[index] = g;
    }
    const rubricErrors = rubricIssues(g, a, path);
    if (rubricErrors.length) {
      errors.push(...rubricErrors);
      continue;
    }
    if (g.errors.filter(e => e.category === 'extra').length > 2)
      issue(path + '/errors', 'schema', 'Tối đa hai lỗi ngoài rubric.');
    const evidence = checkGradeEvidence(g, answer, a.attachments.some((img) => !img.expired));
    if (evidence.invalid)
      issue(path + '/errors', 'schema', 'Trích dẫn bằng chứng phải có thật trong câu trả lời văn bản.');
    for (const e of g.errors) {
      if (
        !a.skills.includes(e.skillId) ||
        (e.patternId && !context.openErrorPatterns.some((p) => p.patternId === e.patternId && p.skillId === e.skillId))
      )
        issue(path + '/errors', 'unknown_reference', 'Lỗi không thuộc kỹ năng/ngữ cảnh.');
      if (privateErrorText(e.label, e.evidence))
        issue(path + '/errors', 'privacy', 'Chẩn đoán lỗi có định danh.');
    }
    const id = 'gr_' + crypto.randomUUID().replaceAll('-', '').slice(0, 20);
    gradeIds.push(id);
    // Current-grade NULL is rechecked in the same batch: an older lease cannot replace a new grade.
    gradeWrites.push(
      db
        .prepare(
          `INSERT INTO grades(id,attempt_id,grader,job_id,result,score,rubric_scores,feedback,correction,errors,created_at${managed ? ',engine_revision' : ''}${listening ? ',listening_revision' : ''}) SELECT ?,?,'ai',?,?,?,?,?,?,?,?${managed ? ',2' : ''}${listening ? ',1' : ''} WHERE ${gate} AND EXISTS(SELECT 1 FROM attempts a WHERE id=? AND learner_id=? AND status='pending' AND current_grade_id IS NULL
          ${latestOnly ? 'AND (' + latestPendingAttemptSql('a') + ')' : ''})`,
        )
        .bind(
          id,
          a.attemptId,
          job.id,
          solutionSeen ? 'incorrect' : g.result,
          solutionSeen ? 0 : g.score,
          JSON.stringify(solutionSeen || !g.rubricScores.length ? [] :
            storedRubricScores(g, a, writeItems.has(a.itemId) ? answer : undefined)),
          solutionSeen ? 'Đã xem lời giải. ' + evidence.feedback : evidence.feedback,
          g.correction,
          JSON.stringify(solutionSeen ? [] : evidence.errors),
          now.toISOString(),
          job.id,
          token,
          a.attemptId,
          job.learner_id,
        ),
    );
    gradeWrites.push(
      db
        .prepare(
          `UPDATE attempts SET status='graded',current_grade_id=? WHERE id=? AND learner_id=? AND status='pending' AND current_grade_id IS NULL AND EXISTS(SELECT 1 FROM grades WHERE id=?) AND ${gate}`,
        )
        .bind(id, a.attemptId, job.learner_id, id, job.id, token),
    );
    if (g.checkItem && !transferPilot && appended.gradingMode !== 'whole-lesson') {
      checks++;
      const checked = lessonItem.safeParse(g.checkItem);
      if (!checked.success) issue(path + '/checkItem', 'schema', 'Câu kiểm tra không hợp lệ.');
      if (g.checkItem.skills.some((sk) => !a.skills.includes(sk)))
        issue(path + '/checkItem', 'unknown_reference', 'Câu kiểm tra chỉ dùng kỹ năng của câu đã chấm.');
      if (checkIds.has(g.checkItem.id)) issue(path + '/checkItem', 'duplicate_item', 'Hai câu kiểm tra trùng ID.');
      checkIds.add(g.checkItem.id);
      const old = await db
        .prepare('SELECT 1 AS found FROM lesson_items WHERE lesson_id=? AND item_id=?')
        .bind(context.lesson.lessonId, g.checkItem.id)
        .first();
      if (old) issue(path + '/checkItem', 'duplicate_item', 'ID câu kiểm tra đã tồn tại.');
      const limit = await db
        .prepare('SELECT limits FROM subjects WHERE id=? AND learner_id=?')
        .bind(context.subject.subjectId, job.learner_id)
        .first<{ limits: string }>();
      errors.push(...itemIssues(g.checkItem, path + '/checkItem', JSON.parse(limit!.limits).maxDifficulty));
      if (g.checkItem.difficulty > JSON.parse(limit!.limits).maxDifficulty)
        issue(path + '/checkItem', 'difficulty_limit', 'Câu kiểm tra vượt mức sổ.');
      const text = [
        g.checkItem.prompt,
        g.checkItem.instructions ?? '',
        g.checkItem.explanation ?? '',
        g.checkItem.solution,
        ...g.checkItem.hints,
        ...(g.checkItem.rubric ?? []).flatMap((r) => [r.criterion, r.description ?? '']),
        ...(g.checkItem.choices ?? []).flatMap((c) => [c.text, c.errorLabel ?? '']),
      ].join('\n');
      if (containsContactDetails(text) || containsPossibleClinicalIdentifier(text, context.subject.sensitivity))
        issue(path + '/checkItem', 'privacy', 'Câu kiểm tra chứa định danh.');
      if (!g.checkItem.key && !g.checkItem.rubric) issue(path + '/checkItem', 'schema', 'Câu kiểm tra cần key hoặc rubric.');
      appended.items.push(g.checkItem);
      let stage = appended.stages.find((s: { stage: string }) => s.stage === 'check');
      if (!stage) {
        stage = { stage: 'check', itemIds: [] };
        appended.stages.push(stage);
      }
      stage.itemIds.push(g.checkItem.id);
      statements.push(
        db
          .prepare(
            `INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at) SELECT ?,?,?,?,'check',?,?,?,?,?,?,'assess_check',?,? WHERE ${gate}`,
          )
          .bind(
            context.lesson.lessonId,
            g.checkItem.id,
            job.learner_id,
            context.subject.subjectId,
            g.checkItem.activity,
            g.checkItem.input,
            JSON.stringify(g.checkItem.skills),
            g.checkItem.difficulty,
            g.checkItem.key ? 1 : 0,
            await promptHash(g.checkItem.prompt),
            JSON.stringify(g.checkItem),
            now.toISOString(),
            job.id,
            token,
          ),
      );
    }
  }
  if (checks)
    statements.push(
      db
        .prepare(`UPDATE learning_lessons SET payload=?,updated=? WHERE id=? AND user_id=? AND payload=? AND ${gate}`)
        .bind(JSON.stringify(appended), now.toISOString(), context.lesson.lessonId, job.learner_id, original!.payload, job.id, token),
    );
  if (checks > 2) issue('/grades', 'schema', 'Tối đa hai câu kiểm tra lại mỗi lần nộp.');
  if (open.some((a) => !seen.has(a.attemptId))) issue('/grades', 'missing_grade', 'Thiếu điểm câu mở.');
  const diagnosed = new Set<string>();
  for (const d of result.diagnosis) {
    const a = all.find((x) => x.attemptId === d.attemptId);
    if (!a?.autoGrade || a.autoGrade.result === 'correct' || diagnosed.has(d.attemptId))
      issue('/diagnosis', 'auto_grade_locked', 'Chẩn đoán chỉ dành cho câu tự động trong ngữ cảnh.');
    diagnosed.add(d.attemptId);
    if (a?.autoGrade) {
      const raw = await db
        .prepare('SELECT answer FROM attempts WHERE id=? AND learner_id=?')
        .bind(a.attemptId, job.learner_id)
        .first<{ answer: string }>();
      for (const e of d.errors) {
        if (containsContactDetails(e.label + e.evidence) || containsPossibleClinicalIdentifier(e.label + e.evidence, context.subject.sensitivity))
          issue('/diagnosis', 'privacy', 'Chẩn đoán lỗi chứa định danh.');
        if (
          !a.skills.includes(e.skillId) ||
          (e.patternId && !context.openErrorPatterns.some((p) => p.patternId === e.patternId && p.skillId === e.skillId))
        )
          issue('/diagnosis', 'unknown_reference', 'Chẩn đoán ngoài ngữ cảnh.');
        if (!e.evidence.trim() || !raw?.answer.includes(e.evidence)) issue('/diagnosis', 'schema', 'Bằng chứng phải có trong câu trả lời.');
      }
      statements.push(
        db
          .prepare(`INSERT INTO attempt_diagnoses(id,attempt_id,job_id,learner_id,errors,created_at) SELECT ?,?,?,?,?,? WHERE ${gate}`)
          .bind('diag_' + crypto.randomUUID(), a.attemptId, job.id, job.learner_id, JSON.stringify(d.errors), now.toISOString(), job.id, token),
      );
    }
  }
  const validEvidence = (attemptId: string, skillId: string) =>
    context.attempts.some(
      (a) =>
        a.attemptId === attemptId &&
        a.skills.includes(skillId) &&
        (!!a.autoGrade || result.grades.some((g) => g.attemptId === attemptId && g.result !== 'ungradable')),
    ) || context.recentEvidence.some((e) => e.attemptId === attemptId && e.skillId === skillId);
  const evidenceIds = new Set([...all.map((a) => a.attemptId), ...context.recentEvidence.map((e) => e.attemptId)]);
  for (const p of result.masteryProposals) {
    if (!context.skills.some((s) => s.skillId === p.skillId) || p.evidenceAttemptIds.some((id) => !validEvidence(id, p.skillId)))
      issue('/masteryProposals', 'unknown_reference', 'Đề xuất phải dựa vào kỹ năng và bằng chứng có trong ngữ cảnh.');
  }
  for (const p of result.reviewProposals)
    if (!context.skills.some((s) => s.skillId === p.skillId)) issue('/reviewProposals', 'unknown_reference', 'Kỹ năng ngoài ngữ cảnh.');
  for (const p of result.errorPatternUpdates)
    if (!context.openErrorPatterns.some((e) => e.patternId === p.patternId) || p.evidenceAttemptIds.some((id) => !evidenceIds.has(id)))
      issue('/errorPatternUpdates', 'unknown_reference', 'Mẫu lỗi/bằng chứng ngoài ngữ cảnh.');
  const updateSubmission = db.prepare(
    `UPDATE submissions SET status=CASE WHEN EXISTS(SELECT 1 FROM attempts WHERE submission_id=submissions.id AND status='pending') THEN 'deferred' ELSE 'graded' END,graded_at=? WHERE id=? AND learner_id=? AND ${gate}`,
  ).bind(now.toISOString(), job.ref_id, job.learner_id, job.id, token);
  const state = errors.length ? { statements: [], guards: [], clipped: [] }
    : await prepareJobStates(db, job, context, result, token, now, transferPilot);
  return {
    errors,
    statements: [...gradeWrites, ...statements, updateSubmission, ...state.statements, roadmapProgressWrite(db,job.learner_id,context.lesson.lessonId,now,gate,[job.id,token])],
    gradeIds,
    skillIds: [...skillIds],
    stateGuards: state.guards,
    clipped: state.clipped,
    lessonGuard: checks ? { id: context.lesson.lessonId, payload: original!.payload } : null,
    latestOnly, omitStaleSummary: changed || transferPilot || managed, attemptGuards: result.grades.map((g) => g.attemptId),
    lateSupersession: latestOnly && result.grades.length ? {
      attemptIds: result.grades.map(grade => grade.attemptId),
      writes: [...gradeWrites, updateSubmission, db.prepare(`INSERT INTO submission_skill_work
        (submission_id,skill_id,learner_id,lesson_id,due_at)
        SELECT DISTINCT a.submission_id,sk.id,a.learner_id,a.lesson_id,?
        FROM attempts a JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id AND g.job_id=?
        JOIN json_each(a.skill_ids) keys JOIN skills sk
          ON sk.id=keys.value AND sk.learner_id=a.learner_id AND sk.subject_id=a.subject_id
        WHERE a.submission_id=? AND a.learner_id=? AND ${gate}
        ON CONFLICT(submission_id,skill_id) DO UPDATE SET
          generation=excluded.generation,due_at=min(submission_skill_work.due_at,excluded.due_at)`)
        .bind(Math.floor(now.getTime()/1000), job.id, job.ref_id, job.learner_id, job.id, token)],
    } : null,
  };
}
