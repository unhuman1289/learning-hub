import { cutoffFor } from '../daily-policy.ts';
import { languageSkill, type LanguagePlanContext, type LanguageSkill } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

type Lane = LanguagePlanContext['lanes'][number];

const skills = JSON.stringify(languageSkill.options);
const primaryBeforeLanguages = (learner: string, subject: string, day: string, cutoff: string) => `EXISTS(
  SELECT 1 FROM learning_lessons l
  WHERE l.id=(SELECT p.id FROM learning_lessons p WHERE p.user_id=${learner} AND p.subject_id=${subject}
    AND p.slot='primary' AND p.package_version IN ('2','3') AND p.language_skill IS NULL
    ORDER BY p.assigned_date DESC,p.updated DESC,p.id DESC LIMIT 1)
    AND (l.assigned_date>=${day} OR coalesce(l.completed_at,'9999')>=${cutoff})
)`;

const laneLastAssignment = (learner: string, subject: string, skill: string) => `SELECT p.id FROM language_assignments p
  WHERE p.learner_id=${learner} AND p.subject_id=${subject} AND p.skill=${skill}
  ORDER BY p.learning_day DESC,p.id DESC LIMIT 1`;

// Preview Speak artifacts remain readable. They have no supported completion rubric, so after
// their original day they no longer block a versioned assignment. Their payload and status stay intact.
const hasCompletionGate = "(a.skill<>'speak' OR json_extract(a.scenario,'$.assessmentVersion')=1)";
const laneUnfinished = (learner: string, subject: string, skill: string, day: string, cutoff: string) => `EXISTS(
  SELECT 1 FROM language_assignments a LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  WHERE a.id=(${laneLastAssignment(learner, subject, skill)})
    AND (a.learning_day>=${day} OR (${hasCompletionGate} AND coalesce(l.completed_at,a.completed_at,'9999')>=${cutoff}))
)`;

/** Scheduled jobs can be queued when any lane is open. Transport readiness is checked in its lease. */
export function languageSubjectEligibleSql(subject: string, day: string, cutoff: string) {
  const learner = subject+'.learner_id', id = subject+'.id';
  return `NOT (${primaryBeforeLanguages(learner,id,day,cutoff)})
    AND EXISTS(SELECT 1 FROM json_each('${skills}') k WHERE NOT (${laneUnfinished(learner,id,'k.value',day,cutoff)}))`;
}

/** Shared by lease read and the assertion in the eventual write batch. */
export const languageLaneCtes = (values = '?,?,?,?,?') => `WITH notebook(learner_id,subject_id,day,cutoff,enabled) AS (VALUES(${values})),
  lane_states AS (
    SELECT k.value AS skill,a.id AS latestAssignmentId,
      CASE
        WHEN a.learning_day>=n.day THEN 'assigned_today'
        WHEN ${primaryBeforeLanguages('n.learner_id','n.subject_id','n.day','n.cutoff')} THEN 'initial_incomplete'
        WHEN a.id IS NOT NULL AND ${hasCompletionGate} AND coalesce(l.completed_at,a.completed_at,'9999')>=n.cutoff THEN 'prior_incomplete'
        WHEN k.value='read' AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'no_source'
        WHEN k.value='listen' AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'audio_unavailable'
        WHEN k.value='speak' AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'call_unavailable'
        ELSE 'eligible'
      END AS reason
    FROM notebook n CROSS JOIN json_each('${skills}') k
    LEFT JOIN language_assignments a ON a.id=(${laneLastAssignment('n.learner_id','n.subject_id','k.value')})
    LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  )`;

export function languageLaneBindings(learner: string, subject: string, day: string, enabled: readonly LanguageSkill[]) {
  return [learner,subject,day,cutoffFor(day),JSON.stringify(enabled)];
}

export async function readLanguageLanes(db: EvidenceDb, learner: string, subject: string, day: string, enabled: readonly LanguageSkill[]) {
  const {results=[]} = await db.prepare(`${languageLaneCtes()} SELECT * FROM lane_states`)
    .bind(...languageLaneBindings(learner,subject,day,enabled)).all<Omit<Lane,'available'>>();
  return results.map(lane=>({...lane,available:lane.reason==='eligible'}));
}

/** Assert the persisted lease still names each lane's current assignment and availability. */
export const languageSnapshotMatchesSql = `json_extract(ai_jobs.context_snapshot,'$.languagePlan.protocol')=1
  AND json_extract(ai_jobs.context_snapshot,'$.languagePlan.subjectId')=ai_jobs.subject_id
  AND json_array_length(ai_jobs.context_snapshot,'$.languagePlan.lanes')=4
  AND NOT EXISTS(
    ${languageLaneCtes(`ai_jobs.learner_id,ai_jobs.subject_id,ai_jobs.learning_day,
      json_extract(ai_jobs.context_snapshot,'$.languagePlan.cutoff'),
      json_array('write',
        CASE WHEN json_array_length(ai_jobs.context_snapshot,'$.languagePlan.readingSources')>0 THEN 'read' END,
        CASE WHEN json_type(ai_jobs.context_snapshot,'$.languagePlan.listeningLocale')='text' THEN 'listen' END,
        CASE WHEN json_type(ai_jobs.context_snapshot,'$.languagePlan.speakingLocale')='text' THEN 'speak' END)`)}
    SELECT 1 FROM lane_states current
    LEFT JOIN json_each(ai_jobs.context_snapshot,'$.languagePlan.lanes') old ON json_extract(old.value,'$.skill')=current.skill
    WHERE current.latestAssignmentId IS NOT json_extract(old.value,'$.latestAssignmentId')
       OR current.reason IS NOT json_extract(old.value,'$.reason')
  )`;
