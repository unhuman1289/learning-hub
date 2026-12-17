import { sealedListeningEvidenceSql } from '../evidence/engine-revision-2.ts';
import {roadmapProgressWrite} from '../roadmap/progress.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import {berlinDay} from '../daily-policy.ts';
import {addDays} from './rules.ts';
import { ApiError } from '../api-error.ts';
import { errorPatternId, sha256Hex } from '../hash.ts';
import { witnessItemSql } from '../ai-jobs/transfer-witness.ts';
import { clampMastery, computeListening, computeSkillState, evidenceFingerprint, type Evidence, type ErrorCategory, type Mastery } from './rules.ts';

const deliveredRevisitItemSql = `(json_extract(j.outcome,'$.errorRevisit.status')='saved'
   AND json_extract(j.outcome,'$.errorRevisit.lessonId')=a.lesson_id
   AND json_extract(j.outcome,'$.errorRevisit.itemId')=a.item_id)`;

export const retentionEligibleSql = `CASE WHEN json_extract(j.outcome,'$.errorRevisit.retentionPolicy') IS NOT 'revisit_item'
  THEN 1 ELSE ${deliveredRevisitItemSql} END AS retention_eligible`;
export const transferFamilySql = "json_extract(j.outcome,'$.errorRevisit.transferFamily') AS transfer_family";

// Ordinary practice remains gradeable. In the transfer pilot only the delivered
// independent item is evidence for skill state, patterns, or retention.
export const transferEvidenceSql = `(json_extract(j.outcome,'$.errorRevisit.evidencePolicy') IS NOT 'transfer_item'
  OR (a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none'
    AND EXISTS(SELECT 1 FROM lesson_items witness_item WHERE witness_item.lesson_id=a.lesson_id
      AND witness_item.item_id=a.item_id AND witness_item.learner_id=a.learner_id AND witness_item.subject_id=a.subject_id
      AND ${witnessItemSql('l', 'j', 'witness_item')})
    AND EXISTS(SELECT 1 FROM grades witness_grade WHERE witness_grade.id=a.current_grade_id
      AND witness_grade.attempt_id=a.id AND witness_grade.grader='auto' AND witness_grade.superseded_by IS NULL
      AND witness_grade.result IN ('correct','partial','incorrect')
      AND json_array_length(witness_grade.rubric_scores)=2)))`;

export const retentionOutcomeJoin = `JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
  LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=a.learner_id AND j.subject_id=a.subject_id AND json_valid(j.outcome)`;

export async function skillEvidence(db: EvidenceDb, learnerId: string, skillId: string) {
  const { results = [] } = await db
    .prepare(
      `SELECT a.id,a.submission_id,a.created_at,a.activity,a.support,a.tutor_evidence,a.attempt_no,a.status,a.context,a.stimulus,i.stage,i.flag,
 ${retentionEligibleSql},${transferFamilySql},
 g.result,g.errors,CASE WHEN g.grader='auto' THEN coalesce((SELECT d.errors FROM attempt_diagnoses d WHERE d.attempt_id=a.id ORDER BY d.created_at DESC LIMIT 1),'[]') ELSE '[]' END AS diagnoses FROM attempts a JOIN grades g ON g.id=a.current_grade_id
 JOIN lesson_items i ON i.lesson_id=a.lesson_id AND i.item_id=a.item_id
 ${retentionOutcomeJoin}
 WHERE a.learner_id=? AND EXISTS(SELECT 1 FROM json_each(a.skill_ids) WHERE value=?) AND ${transferEvidenceSql} AND ${sealedListeningEvidenceSql()}
 ORDER BY a.created_at,a.id`,
    )
    .bind(learnerId, skillId)
    .all<Record<string, unknown>>();
  return results.map((r) => ({
    id: r.id as string,
    submissionId: r.submission_id as string,
    at: r.created_at as string,
    activity: r.activity as Evidence['activity'],
    result: r.result as Evidence['result'],
    support: r.support as Evidence['support'],
    ...(r.tutor_evidence === 'none' ? {} : {tutorExposed:true}),
    attemptNo: r.attempt_no as number,
    stimulus: r.stimulus as Evidence['stimulus'],
    status: r.status as Evidence['status'],
    context: r.context as Evidence['context'],
    stage: r.stage as string,
    itemVoid: r.flag === 'item_void',
    ...(r.retention_eligible ? {} : {retentionEligible:false}),
    ...(r.transfer_family ? {transferFamily:r.transfer_family} : {}),
    errors: (
      [...JSON.parse(r.errors as string), ...JSON.parse(String(r.diagnoses ?? '[]'))] as {
        skillId?: string;
        label: string;
        category: ErrorCategory;
        unverified?: boolean;
      }[]
    )
      .filter((e) => !e.unverified && (!e.skillId || e.skillId === skillId))
      .map((e) => ({ label: e.label, category: e.category })),
  })) as Evidence[];
}

/** Read revision before evidence; a newer computation wins. Pattern writes use a unique batch token. */
export async function recomputeSkill(db: EvidenceDb, learnerId: string, skillId: string, now = new Date(), lessonId?:string) {
  for (let retry = 0; retry < 3; retry++) {
    // Skill and current state in one query; a request on Workers Free may make only ~50 D1 queries.
    const row = await db
      .prepare(
        `SELECT sk.subject_id,st.skill_id AS state_skill,st.revision,st.evidence_hash,st.mastery,st.mastery_source,st.mastery_reason,st.review_source,
           st.next_review_day,st.review_kind,st.review_interval_days,st.review_step_day,st.maintained,
           st.mastery_ceiling,st.dim_retention,st.recent_exposure,st.stuck_on,st.listening
         FROM skills sk LEFT JOIN skill_states st ON st.skill_id=sk.id WHERE sk.id=? AND sk.learner_id=?`,
      )
      .bind(skillId, learnerId)
      .first<{
        subject_id: string;
        state_skill: string | null;
        revision: number;
        evidence_hash: string;
        mastery: Mastery;
        mastery_source: string;
        mastery_reason: string;
        review_source: string;
        next_review_day: string | null;
        review_kind: string | null;
        review_interval_days: number | null;
        review_step_day: string | null;
        maintained: number;
        mastery_ceiling: string;
        dim_retention: number;
        recent_exposure: string;
        stuck_on: string | null;
        listening: string | null;
      }>();
    if (!row) throw new ApiError(404, 'Không tìm thấy kỹ năng.');
    const skill = { subject_id: row.subject_id },
      old = row.state_skill ? row : null;
    const rows = await skillEvidence(db, learnerId, skillId),
      state = { ...computeSkillState(rows, now), listening: computeListening(rows, now) },
      listening = JSON.stringify(state.listening),
      hash = await sha256Hex(evidenceFingerprint(rows));
    // With no new evidence, AI decisions stand: mastery while within the rules ceiling, the review
    // date it proposed, and the error patterns it resolved. New evidence recomputes everything.
    const unchanged = !!old && old.evidence_hash === hash;
    const preserve = unchanged && old.mastery_source !== 'rules' && !clampMastery(old.mastery, state.masteryCeiling).clipped;
    const keepReview = old?.review_source === 'ai' && (unchanged ||
      (old.review_step_day === state.review.stepDay && old.next_review_day !== null &&
        state.review.nextReviewDay !== null && old.next_review_day < state.review.nextReviewDay));
    // The nightly refresh only matters when time moved a value (overdue review, 14-day exposure); skip no-op writes.
    if (
      unchanged &&
      listening === old.listening &&
      (preserve ? old.mastery : state.mastery) === old.mastery &&
      state.masteryCeiling === old.mastery_ceiling &&
      state.dimensions.retention === old.dim_retention &&
      JSON.stringify(state.recentExposure) === old.recent_exposure &&
      (state.stuckOn ?? null) === old.stuck_on &&
      state.review.intervalDays === old.review_interval_days &&
      state.review.stepDay === old.review_step_day &&
      Number(state.review.maintained) === old.maintained &&
      (keepReview || state.review.nextReviewDay === old.next_review_day)
    ) {
      // The skill may already include grades that its originating lesson has yet to apply.
      const touch = db.prepare('UPDATE skill_states SET updated_at=? WHERE skill_id=? AND revision=?')
        .bind(now.toISOString(), skillId, old.revision);
      if (lessonId) await db.batch([touch, roadmapProgressWrite(db, learnerId, lessonId, now)]);
      else await touch.run();
      return state;
    }
    const token = crypto.randomUUID(),
      stamp = now.toISOString(),
      revision = old?.revision ?? -1;
    const columns = [
      'skill_id',
      'learner_id',
      'subject_id',
      'mastery',
      'mastery_ceiling',
      'mastery_source',
      'mastery_reason',
      'dim_knowledge',
      'dim_recognition',
      'dim_application',
      'dim_retention',
      'exposure',
      'recent_exposure',
      'stuck_on',
      'attempts_total',
      'last_attempt_at',
      'last_independent_at',
      'review_interval_days',
      'next_review_day',
      'review_kind',
      'review_step_day',
      'maintained',
      'review_source',
      'listening',
      'evidence_hash',
      'recompute_token',
      'updated_at',
      'revision',
    ];
    const values = [
      skillId,
      learnerId,
      skill.subject_id,
      preserve ? old.mastery : state.mastery,
      state.masteryCeiling,
      preserve ? old.mastery_source : 'rules',
      preserve ? old.mastery_reason : 'Tính từ bài làm đã chấm',
      state.dimensions.knowledge,
      state.dimensions.recognition,
      state.dimensions.application,
      state.dimensions.retention,
      JSON.stringify(state.exposure),
      JSON.stringify(state.recentExposure),
      state.stuckOn,
      state.attemptsTotal,
      state.lastAttemptAt,
      state.lastIndependentAt,
      state.review.intervalDays,
      keepReview ? old.next_review_day : state.review.nextReviewDay,
      keepReview ? old.review_kind : state.review.kind,
      state.review.stepDay,
      state.review.maintained ? 1 : 0,
      keepReview ? 'ai' : 'rules',
      listening,
      hash,
      token,
      stamp,
      revision + 1,
    ];
    const write = db
      .prepare(
        `INSERT INTO skill_states(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')}) ON CONFLICT(skill_id) DO UPDATE SET ${columns
          .slice(1)
          .map((c) => `${c}=excluded.${c}`)
          .join(',')} WHERE skill_states.revision=?`,
      )
      .bind(...values, revision);
    const gate = 'EXISTS(SELECT 1 FROM skill_states WHERE skill_id=? AND recompute_token=?)';
    const statements = [
      write,
      db
        .prepare(
          'UPDATE subjects SET revision=revision+1 WHERE id=? AND learner_id=? AND EXISTS(SELECT 1 FROM skill_states WHERE skill_id=? AND recompute_token=?)',
        )
        .bind(skill.subject_id, learnerId, skillId, token),
    ];
    if (!unchanged)
      statements.push(
        db.prepare(`UPDATE error_patterns SET status='resolved',resolved_at=? WHERE skill_id=? AND ${gate}`).bind(stamp, skillId, skillId, token),
      );
    if (!unchanged) {
      const patterns = await Promise.all(state.errors.map(async p => [
        await errorPatternId(skillId, p.labelNorm), p.label, p.labelNorm, p.category, p.confidence, p.status,
        p.occurrences, p.daysSeen, JSON.stringify(p.exampleAttemptIds), p.firstSeenAt, p.lastSeenAt, p.resolvedAt,
      ]));
      // Group writes so a skill with many patterns still fits a Worker invocation.
      for (let i = 0; i < patterns.length; i += 16) {
        statements.push(db.prepare(`INSERT INTO error_patterns(
          id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,
          example_attempt_ids,first_seen_at,last_seen_at,resolved_at)
          SELECT json_extract(value,'$[0]'),?,?,?,json_extract(value,'$[1]'),json_extract(value,'$[2]'),
            json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),json_extract(value,'$[6]'),
            json_extract(value,'$[7]'),json_extract(value,'$[8]'),json_extract(value,'$[9]'),json_extract(value,'$[10]'),
            json_extract(value,'$[11]')
          FROM json_each(?) WHERE ${gate}
          ON CONFLICT(skill_id,label_norm) DO UPDATE SET label=excluded.label,category=excluded.category,
            confidence=excluded.confidence,status=excluded.status,occurrences=excluded.occurrences,days_seen=excluded.days_seen,
            example_attempt_ids=excluded.example_attempt_ids,first_seen_at=excluded.first_seen_at,
            last_seen_at=excluded.last_seen_at,resolved_at=excluded.resolved_at`)
          .bind(learnerId, skill.subject_id, skillId, JSON.stringify(patterns.slice(i, i + 16)), skillId, token));
      }
    }
    if(lessonId)statements.push(roadmapProgressWrite(db,learnerId,lessonId,now,gate,[skillId,token]));
    statements.push(db.prepare('SELECT recompute_token FROM skill_states WHERE skill_id=?').bind(skillId));
    const results = (await db.batch(statements)) as { results?: { recompute_token: string }[] }[];
    if (results.at(-1)?.results?.[0]?.recompute_token === token) return state;
  }
  throw new ApiError(409, 'Tiến độ vừa thay đổi. Tính lại từ dữ liệu mới.');
}
const enqueueGradedSkills = `INSERT OR IGNORE INTO submission_skill_work(submission_id,skill_id,learner_id,lesson_id,due_at)
  SELECT DISTINCT a.submission_id,sk.id,a.learner_id,a.lesson_id,?
  FROM attempts a JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
  JOIN json_each(a.skill_ids) keys JOIN skills sk
    ON sk.id=keys.value AND sk.learner_id=a.learner_id AND sk.subject_id=a.subject_id
  JOIN submissions s ON s.id=a.submission_id AND s.learner_id=a.learner_id
  WHERE a.status='graded'`;

export async function recoverEvidenceOnReplay(db: EvidenceDb, learnerId: string, submissionId: string, now: Date) {
  // Confirm saved work during rollback without admitting new derived work.
  const admissionOpen = 'NOT EXISTS(SELECT 1 FROM assessment_rollback_fence WHERE id=1)';
  await db.batch([
    db.prepare(`${enqueueGradedSkills}
      AND a.submission_id=? AND a.learner_id=? AND s.skill_recovery_seeded=0 AND ${admissionOpen}`)
      .bind(Math.floor(now.getTime()/1000), submissionId, learnerId),
    db.prepare(`UPDATE submissions SET skill_recovery_seeded=1 WHERE id=? AND learner_id=? AND skill_recovery_seeded=0 AND ${admissionOpen}`)
      .bind(submissionId, learnerId),
  ]);
}

/** One bounded sweep of the recent deployment window. Fingerprints are checked by recomputeSkill. */
export async function discoverRecentSubmissionSkills(db: EvidenceDb, now: Date) {
  const stamp = now.toISOString();
  const floor = new Date(now.getTime() - 129_600_000).toISOString();
  await db.prepare(`INSERT OR IGNORE INTO submission_skill_scan(id,window_start,window_end,cursor_at,cursor_id)
    VALUES(1,?,?,?,'')`).bind(floor, stamp, floor).run();
  const scan = await db.prepare('SELECT * FROM submission_skill_scan WHERE id=1 AND finished=0')
    .first<{window_start:string;window_end:string;cursor_at:string;cursor_id:string}>();
  if (!scan) return;
  const { results = [] } = await db.prepare(`SELECT id,created_at FROM submissions INDEXED BY submissions_skill_scan
    WHERE created_at>=? AND created_at<=? AND (created_at,id)>(?,?) ORDER BY created_at,id LIMIT 4`)
    .bind(scan.window_start, scan.window_end, scan.cursor_at, scan.cursor_id).all<{id:string;created_at:string}>();
  const last = results.at(-1);
  if (!last) {
    await db.prepare('UPDATE submission_skill_scan SET finished=1 WHERE id=1 AND window_end=? AND cursor_at=? AND cursor_id=?')
      .bind(scan.window_end, scan.cursor_at, scan.cursor_id).run();
    return;
  }
  await db.batch([
    db.prepare(`${enqueueGradedSkills} AND s.skill_recovery_seeded=0 AND a.submission_id IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM submission_skill_scan WHERE id=1 AND finished=0 AND window_end=? AND cursor_at=? AND cursor_id=?)`)
      .bind(Math.floor(now.getTime()/1000), JSON.stringify(results.map(row=>row.id)), scan.window_end, scan.cursor_at, scan.cursor_id),
    db.prepare(`UPDATE submissions SET skill_recovery_seeded=1
      WHERE skill_recovery_seeded=0 AND id IN (SELECT value FROM json_each(?))
        AND EXISTS(SELECT 1 FROM submission_skill_scan WHERE id=1 AND finished=0 AND window_end=? AND cursor_at=? AND cursor_id=?)`)
      .bind(JSON.stringify(results.map(row=>row.id)), scan.window_end, scan.cursor_at, scan.cursor_id),
    db.prepare('UPDATE submission_skill_scan SET cursor_at=?,cursor_id=? WHERE id=1 AND finished=0 AND window_end=? AND cursor_at=? AND cursor_id=?')
      .bind(last.created_at, last.id, scan.window_end, scan.cursor_at, scan.cursor_id),
  ]);
}

type SubmissionSkill = { submission_id: string; skill_id: string; learner_id: string; lesson_id: string; generation: string };

async function completeSubmissionSkill(db: EvidenceDb, work: SubmissionSkill, now: Date) {
  await recomputeSkill(db, work.learner_id, work.skill_id, now, work.lesson_id);
  await db.prepare('DELETE FROM submission_skill_work WHERE submission_id=? AND skill_id=? AND learner_id=? AND generation=?')
    .bind(work.submission_id, work.skill_id, work.learner_id, work.generation).run();
}

export async function recomputeSubmission(db: EvidenceDb, learnerId: string, submissionId: string, now = new Date()) {
  const { results = [] } = await db
    .prepare(`SELECT submission_id,skill_id,learner_id,lesson_id,generation FROM submission_skill_work
      WHERE submission_id=? AND learner_id=? ORDER BY skill_id`)
    .bind(submissionId, learnerId).all<SubmissionSkill>();
  for (const work of results) await completeSubmissionSkill(db, work, now);
}

export async function recoverSubmissionSkills(db: EvidenceDb, now: Date, limit: number, budgeted: EvidenceDb = db) {
  const stamp = Math.floor(now.getTime() / 1000);
  const { results = [] } = await db.prepare(`SELECT submission_id,skill_id,learner_id,lesson_id,generation
    FROM submission_skill_work WHERE due_at<=? ORDER BY due_at,submission_id,skill_id LIMIT ?`)
    .bind(stamp, limit).all<SubmissionSkill>();
  let failed = 0;
  for (const work of results) {
    try {
      await completeSubmissionSkill(budgeted, work, now);
    } catch {
      failed++;
      await db.prepare(`UPDATE submission_skill_work SET due_at=? WHERE submission_id=? AND skill_id=? AND learner_id=? AND generation=? AND due_at<=?`)
        .bind(stamp + 3600, work.submission_id, work.skill_id, work.learner_id, work.generation, stamp).run();
    }
  }
  return { refreshed: results.length - failed, failed };
}
export async function readSubjectSkills(db: EvidenceDb, learnerId: string, subjectId: string) {
  const { results = [] } = await db
    .prepare(
      `SELECT s.*,st.mastery,st.mastery_ceiling,st.dim_knowledge,st.dim_recognition,st.dim_application,st.dim_retention,st.next_review_day,st.review_kind,st.maintained,st.attempts_total,st.last_attempt_at,st.recent_exposure,st.stuck_on,st.revision AS state_revision FROM skills s LEFT JOIN skill_states st ON st.skill_id=s.id WHERE s.learner_id=? AND s.subject_id=? ORDER BY s.path_order,s.id`,
    )
    .bind(learnerId, subjectId)
    .all<Record<string, unknown>>();
  const { results: errors = [] } = await db
    .prepare('SELECT * FROM error_patterns WHERE learner_id=? AND subject_id=? ORDER BY last_seen_at DESC')
    .bind(learnerId, subjectId)
    .all<Record<string, unknown>>();
  return {skills:results,errors};
}
export async function readSubjectEffort(db:EvidenceDb,learnerId:string,subjectId:string,now=new Date()){
  const from=addDays(berlinDay(now),-13);
  const effort=await db.prepare(`SELECT
 (SELECT coalesce(sum(seconds),0)/60.0 FROM study_time WHERE user_id=? AND day>=? AND track IN (?,coalesce((SELECT legacy_track FROM subjects WHERE id=? AND learner_id=?),''))) AS minutes,
 (SELECT count(DISTINCT day) FROM study_time WHERE user_id=? AND day>=? AND seconds>0 AND track IN (?,coalesce((SELECT legacy_track FROM subjects WHERE id=? AND learner_id=?),''))) AS days,
 (SELECT count(*) FROM attempts WHERE learner_id=? AND subject_id=? AND day>=?) AS attempts,
 (SELECT count(*) FROM attempts WHERE learner_id=? AND subject_id=? AND day>=? AND attempt_no>1) AS retries`).bind(learnerId,from,subjectId,subjectId,learnerId,learnerId,from,subjectId,subjectId,learnerId,learnerId,subjectId,from,learnerId,subjectId,from).first<{minutes:number;days:number;attempts:number;retries:number}>();
  return effort;
}
