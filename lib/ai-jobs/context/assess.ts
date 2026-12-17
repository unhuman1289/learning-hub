import { managedWrittenDisclosureSql } from '../managed-engine.ts';
import { issuedStimulus, sealedListeningEvidenceSql } from '../../evidence/engine-revision-2.ts';
import { audioSpec } from '../../contracts/lesson-package-v3.ts';
import type { EvidenceDb } from '../../evidence/submit.ts';
import { addDays } from '../../learner-model/rules.ts';
import { assessContext, type AssessContext } from '../../contracts/ai-common.ts';
import { contextHash, learnerContext, skillContext, safeText, canonical, type Job } from './common.ts';
import { AmbiguousRubricError, hasAmbiguousRubric } from '../apply/rubric.ts';
import { latestPendingAttemptSql, mustUseLatestAssessmentSql } from '../assessment-status.ts';
import { criterionIdentity } from '../../lesson-v2/rubric.ts';
import { transferWitnessVersion } from '../transfer-witness.ts';

export class AssessmentContextTooLarge extends Error {
  constructor() {
    super('Assess context exceeds safe size.');
  }
}

export async function buildAssessContext(db: EvidenceDb, job: Job, environment: string, now = new Date()): Promise<AssessContext> {
  const dispute =
    job.purpose === 'recheck'
      ? await db.prepare('SELECT * FROM disputes WHERE id=? AND learner_id=?').bind(job.ref_id, job.learner_id).first<Record<string, unknown>>()
      : null;
  const sub = await db
    .prepare(
      `SELECT s.*,l.template,l.subject_id, json_extract(l.payload,'$.gradingMode') AS grading_mode,
        length(CAST(l.payload AS BLOB)) AS lesson_bytes,j.assignment_protocol AS origin_assignment_protocol,
        CASE WHEN json_extract(j.outcome,'$.errorRevisit.witnessVersion')='${transferWitnessVersion}'
          THEN json_extract(j.outcome,'$.errorRevisit.itemId') END AS transfer_item,
        ${mustUseLatestAssessmentSql('s','l.subject_id','?1')} AS legacy_adopted
        FROM submissions s JOIN learning_lessons l ON l.id=s.lesson_id AND l.user_id=s.learner_id
        LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=l.user_id
          AND j.subject_id=l.subject_id AND json_valid(j.outcome)
        WHERE s.learner_id=?2
          AND s.id=${dispute ? '(SELECT submission_id FROM attempts WHERE id=?3)' : '?3'}`,
    )
    .bind(job.id, job.learner_id, dispute?.attempt_id ?? job.ref_id)
    .first<Record<string, unknown>>();
  if (!sub) throw new Error('Assessment reference not found.');
  const managed = sub.engine_revision === 2;
  // A human replacement of an exact grade remains outside managed assessment work.
  const pendingOnly = managed ? "AND a.status='pending' AND a.current_grade_id IS NULL" : '';
  const { results: keys = [] } = await db.prepare(`SELECT a.id FROM attempts a INDEXED BY attempts_submission
    WHERE a.submission_id=? AND a.learner_id=? AND a.item_id IS NOT ? AND (?=0 OR (${latestPendingAttemptSql('a')}))
      ${pendingOnly} ${dispute ? 'AND a.id=?' : ''}
    ORDER BY a.rowid LIMIT 26`).bind(sub.id, job.learner_id, sub.transfer_item, Number(sub.legacy_adopted), ...(dispute ? [dispute.attempt_id] : []))
    .all<{ id: string }>();
  const ids = JSON.stringify(keys.map(row => row.id));
  if (keys.length > 25) throw new AssessmentContextTooLarge();
  const rows = `FROM json_each(?) keys CROSS JOIN attempts a ON a.id=keys.value
    JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id
    LEFT JOIN grades g ON g.id=a.current_grade_id
    WHERE (?=0 OR g.grader IS NOT 'auto') ${pendingOnly}`;
  const skipAuto = Number(!managed && !dispute && sub.grading_mode === 'whole-lesson');
  const size = await db.prepare(`SELECT sum(length(CAST(a.answer AS BLOB))+length(CAST(i.payload AS BLOB))) AS bytes ${rows}`)
    .bind(ids, skipAuto).first<{ bytes: number | null }>();
  if ((size?.bytes ?? 0) + Number(sub.lesson_bytes) > 1_400_000) throw new AssessmentContextTooLarge();
  const lessonRow = await db.prepare('SELECT payload FROM learning_lessons WHERE id=? AND user_id=?')
    .bind(sub.lesson_id, job.learner_id).first<{ payload: string }>();
  if (!lessonRow) throw new Error('Assessment lesson not found.');
  const subject = await db
    .prepare('SELECT * FROM subjects WHERE id=? AND learner_id=?')
    .bind(sub.subject_id, job.learner_id)
    .first<Record<string, unknown>>();
  if (!subject) throw new Error('Assessment notebook not found.');
  const sensitivity = subject.sensitivity as 'normal' | 'clinical' | 'child_dev';
  const lesson = JSON.parse(lessonRow.payload);
  if (managed && (lesson.engineRevision !== 2 || dispute || sensitivity !== 'normal' ||
      !await db.prepare(`SELECT 1 WHERE ${managedWrittenDisclosureSql}`).bind(job.learner_id).first()))
    throw new Error('Unsupported managed assessment.');
  const learner = await learnerContext(db, job.learner_id, environment);

  const assigned = managed ? await db.prepare(`SELECT seal.goal_metadata_hash,g.metadata FROM lesson_engine_seals seal
    LEFT JOIN goal_assignments g ON g.lesson_id=seal.lesson_id AND g.learner_id=? AND g.subject_id=?
      AND g.metadata_hash=seal.goal_metadata_hash WHERE seal.lesson_id=?`).bind(job.learner_id,sub.subject_id,sub.lesson_id)
    .first<{goal_metadata_hash:string; metadata:string|null}>() : null;
  if (managed && (!assigned || (sub.origin_assignment_protocol === 1
    ? !assigned.goal_metadata_hash || !assigned.metadata
    : assigned.goal_metadata_hash !== '')))
    throw new Error('Missing issued assessment seal or Goal stimulus.');
  const scenario = assigned?.metadata ? JSON.parse(assigned.metadata) : null;
  const issuedItems = new Map<string, {rubric?: AssessContext['attempts'][number]['rubric']; audio?: {lines:unknown}}>(
    managed ? lesson.items.map((item: {id:string}) => [item.id,item]) : []);

  const { results: attempts = [] } = await db
    .prepare(
      `SELECT a.*,i.stage,i.payload,g.result,g.grader,g.feedback ${rows} ORDER BY a.item_id`,
    )
    // A recheck looks only at the disputed answer, graded by the grade under dispute.
    .bind(ids, skipAuto)
    .all<Record<string, unknown>>();
  const attachmentIds = attempts.flatMap(attempt => JSON.parse(String(attempt.attachment_ids)) as string[]);
  const { results: images = [] } = attachmentIds.length
    ? await db.prepare('SELECT id,mime,expires_at,deleted_at FROM attachments WHERE learner_id=? AND id IN (SELECT value FROM json_each(?))')
      .bind(job.learner_id, JSON.stringify(attachmentIds))
      .all<{ id: string; mime: string; expires_at: string; deleted_at: string | null }>()
    : {};
  const imagesById = new Map(images.map(image => [image.id, image]));
  const items = [];
  const rawRubrics: AssessContext['attempts'][number]['rubric'][] = [];
  for (const a of attempts) {
    const item = JSON.parse(String(a.payload));
    // Dictation already has deterministic feedback. Keep answer keys out of a submission's AI diagnosis.
    if (!dispute && a.grader === 'auto' && item.key?.type === 'dictation') continue;
    const photos = (JSON.parse(String(a.attachment_ids)) as string[]).map(id => {
      const image = imagesById.get(id);
      return {
        attachmentId: id,
        url: `/api/automation/v2/jobs/${job.id}/attachments/${id}`,
        mime: image?.mime ?? 'image/jpeg',
        expired: !image || !!image.deleted_at || image.expires_at <= now.toISOString(),
      };
    });
    const { results: previous = [] } = await db
      .prepare(
        'SELECT a.answer,g.result,g.feedback FROM attempts a LEFT JOIN grades g ON g.id=a.current_grade_id WHERE a.learner_id=? AND a.lesson_id=? AND a.item_id=? AND a.attempt_no<? ORDER BY a.attempt_no DESC LIMIT 3',
      )
      .bind(job.learner_id, a.lesson_id, a.item_id, a.attempt_no)
      .all<{ answer: string; result: string | null; feedback: string | null }>();
    const issued = issuedItems.get(String(a.item_id));
    const transcript = lesson.listeningRevision === 1
      ? issued?.audio && audioSpec.shape.lines.safeParse(issued.audio.lines)
      : item.audio && (item.input === 'long' || lesson.gradingMode === 'whole-lesson')
        ? audioSpec.shape.lines.safeParse(item.audio.lines) : undefined;
    if (lesson.listeningRevision === 1 && issued?.audio && (!transcript?.success || a.listening_plays == null))
      throw new Error('Missing sealed listening evidence.');
    const rubric = managed ? issuedItems.get(String(a.item_id))?.rubric : item.rubric;
    if (managed && !rubric?.length) throw new Error('Missing issued rubric.');
    rawRubrics.push(rubric ?? null);
    items.push({
      ...(transcript?.success ? { transcript: transcript.data.map(line => ({ ...line, text: safeText(line.text, sensitivity) })) } : {}),
      ...(lesson.listeningRevision === 1 && issued?.audio ? { listening: { stimulus:a.stimulus, plays:a.listening_plays } } : {}),
      attemptId: a.id,
      itemId: a.item_id,
      stage: a.stage,
      activity: a.activity,
      input: item.input,
      ...(item.input === 'code' ? { language: item.language, starter: safeText(item.starter, sensitivity) } : {}),
      skills: JSON.parse(String(a.skill_ids)),
      prompt: safeText(item.prompt, sensitivity),
      ...(managed && item.instructions ? {instructions:safeText(item.instructions, sensitivity)} : {}),
      ...(dispute ? Object.fromEntries(['choices', 'left', 'right', 'steps'].flatMap(field =>
        Array.isArray(item[field]) ? [[field, item[field].map((option: { id: string; text: string }) => ({
          id: option.id, text: safeText(option.text, sensitivity),
        }))]] : [])) : {}),
      rubric: rubric ?? null,
      solution: safeText(item.solution, sensitivity),
      key: item.key ?? null,
      answer: safeText(a.answer, sensitivity),
      attachments: photos,
      support: a.support,
      attemptNo: a.attempt_no,
      previousAttempts: previous.map((p) => ({
        answer: safeText(p.answer, sensitivity),
        result: p.result,
        feedback: safeText(p.feedback, sensitivity),
      })),
      autoGrade: a.grader === 'auto' ? { result: String(a.result), expected: safeText(item.solution, sensitivity), chosenErrorLabel: null } : null,
    });
  }
  const data = await skillContext(db, job.learner_id, String(sub.subject_id));
  const skillIds = new Set(items.flatMap((a) => a.skills as string[]));
  const { results: evidence = [] } = await db
    .prepare(
      `SELECT a.id,a.day,a.activity,a.support,a.skill_ids,g.result FROM attempts a JOIN grades g ON g.id=a.current_grade_id
       JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id
       LEFT JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id
       LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=a.learner_id AND j.subject_id=a.subject_id AND json_valid(j.outcome)
       WHERE a.learner_id=? AND a.subject_id=? AND a.day>=? AND a.status='graded' AND ${sealedListeningEvidenceSql()}
         AND json_extract(j.outcome,'$.errorRevisit.evidencePolicy') IS NOT 'transfer_item'
       ORDER BY a.created_at DESC LIMIT 40`,
    )
    .bind(job.learner_id, sub.subject_id, addDays(job.learning_day, -13))
    .all<Record<string, unknown>>();
  const { results: calibration = [] } = await db
    .prepare(
      `SELECT g.result AS originalResult,r.result AS finalResult,d.resolution_note AS note FROM disputes d JOIN attempts a ON a.id=d.attempt_id JOIN grades g ON g.id=d.grade_id JOIN grades r ON r.id=d.resolution_grade_id WHERE d.learner_id=? AND a.subject_id=? AND d.status='overturned' AND d.created_at>=? ORDER BY d.created_at DESC LIMIT 5`,
    )
    .bind(job.learner_id, sub.subject_id, addDays(job.learning_day, -13))
    .all<Record<string, unknown>>();
  const context: Record<string, unknown> = {
    contract: 'assess-context/1',
    ...(managed ? {engineRevision:2, issuedStimulus:safeText(issuedStimulus(lesson, scenario), sensitivity)} : {}),
    ...(managed && lesson.listeningRevision === 1 ? {listeningRevision:1} : {}),
    jobId: job.id,
    purpose: job.purpose,
    contextHash: 'sha256:' + '0'.repeat(64),
    learner: dispute ? { explainLanguage: learner.public.explainLanguage } : learner.public,
    subject: {
      subjectId: subject.id,
      title: safeText(subject.title, sensitivity),
      goal: safeText(subject.goal, sensitivity),
      level: safeText(subject.level, sensitivity),
      instructions: safeText(subject.instructions ?? '', sensitivity).slice(0, 4000),
      sensitivity,
    },
    lesson: {
      lessonId: sub.lesson_id,
      title: safeText(lesson.title, sensitivity),
      objective: safeText(lesson.objective, sensitivity),
      template: sub.template,
      sheetRules: lesson.sheet?.rules ?? [],
    },
    attempts: items,
    skills: data.skills.filter((s) => skillIds.has(s.skillId)),
    openErrorPatterns: data.errors.filter((e) => e.status !== 'resolved' && skillIds.has(e.skillId)).slice(0, 10),
    recentEvidence: evidence
      .flatMap((e) =>
        (JSON.parse(String(e.skill_ids)) as string[])
          .filter((id) => skillIds.has(id))
          .map((id) => ({ attemptId: e.id, skillId: id, day: e.day, activity: e.activity, result: e.result, support: e.support })),
      )
      .slice(0, 40),
    recheck: dispute
      ? {
          disputeId: dispute.id,
          attemptId: dispute.attempt_id,
          originalGradeId: dispute.grade_id,
          reason: dispute.reason,
          message: safeText(dispute.message, sensitivity),
        }
      : null,
    calibration: calibration.map((x) => ({ ...x, note: safeText(x.note, sensitivity) })),
    truncated: [],
  };
  // Rechecks do not send profile identity, including a profile name repeated in free text.
  const displayName = learner.public.displayName;
  const namePattern = dispute && displayName && displayName !== 'Người học'
    ? new RegExp(`(?<![\\p{L}\\p{N}])${displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'gu')
    : null;
  const clean = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(clean)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
        : typeof v === 'string'
          ? (namePattern ? v.replaceAll(job.learner_id, '[id riêng]').replace(namePattern, '[người học]') : v.replaceAll(job.learner_id, '[id riêng]'))
          : v;
  const safe = clean(context) as Record<string, unknown>,
    truncated = safe.truncated as string[];
  const bytes = () => new TextEncoder().encode(canonical(safe)).length;
  for (const a of safe.attempts as typeof items)
    if (bytes() > 96 * 1024) {
      a.previousAttempts = [];
      truncated.push('previousAttempts:' + a.attemptId);
    }
  if (bytes() > 96 * 1024) {
    safe.recentEvidence = [];
    truncated.push('recentEvidence');
  }
  if (bytes() > 96 * 1024) {
    safe.calibration = [];
    truncated.push('calibration');
  }
  if (bytes() > 96 * 1024) throw new AssessmentContextTooLarge();
  safe.contextHash = await contextHash({ ...safe, contextHash: undefined });
  const parsed = assessContext.parse(safe);
  if (hasAmbiguousRubric(parsed.attempts, !!dispute) || parsed.attempts.some((attempt, index) =>
    (!!dispute || !attempt.autoGrade) && attempt.rubric?.some((criterion, at) =>
      criterionIdentity(criterion.criterion) !== criterionIdentity(rawRubrics[index]![at].criterion))))
    throw new AmbiguousRubricError();
  return parsed;
}
