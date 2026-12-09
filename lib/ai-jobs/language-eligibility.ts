import { cutoffFor } from '../daily-policy.ts';
import { languageSkill, type LanguagePlanContext, type LanguageSkill } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

type Lane = LanguagePlanContext['lanes'][number];

export const languageRequestSubjectSql = "s.learning_purpose='language' AND s.target_language IS NOT NULL AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore' AND u.status='active'";

const skills = JSON.stringify(languageSkill.options);
const legacyPrimaryId = (learner:string,subject:string) => `SELECT p.id FROM learning_lessons p
  WHERE p.user_id=${learner} AND p.subject_id=${subject}
    AND p.slot='primary' AND p.package_version IN ('2','3') AND p.language_skill IS NULL
  ORDER BY p.assigned_date DESC,p.updated DESC,p.id DESC LIMIT 1`;

const primaryBeforeLanguages = (learner: string, subject: string, day: string, cutoff: string, earlierPrimary = 'NULL') => `EXISTS(
  SELECT 1 FROM learning_lessons l
  WHERE l.id=(${legacyPrimaryId(learner,subject)})
    AND (l.assigned_date>=${day} OR coalesce(l.completed_at,'9999')>=${cutoff})
    AND NOT (l.id IS ${earlierPrimary} AND l.assigned_date<${day} AND l.completed_at IS NULL)
)`;

export const skillSplitKeySuffix = ':skill-split';
export function skillSplitReference(job:{dedupe_key?:string;ref_id:string|null}) {
  return job.dedupe_key?.endsWith(skillSplitKeySuffix) ? job.ref_id : null;
}

// Scope is checked again by the shared lane query under both lease and apply.
export function readSkillSplitTarget(db:EvidenceDb,learner:string,subject:string,day:string) {
  return db.prepare(`SELECT l.id FROM subjects s JOIN user u ON u.id=s.learner_id
    JOIN learning_lessons l ON l.id=(${legacyPrimaryId('s.learner_id','s.id')})
    WHERE s.learner_id=? AND s.id=? AND s.status='active' AND u.status='active'
      AND s.learning_purpose='language' AND s.target_language IS NOT NULL
      AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore'
      AND l.assigned_date<? AND l.completed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM language_assignments a WHERE a.learner_id=s.learner_id AND a.subject_id=s.id)`)
    .bind(learner,subject,day).first<{id:string}>();
}

const laneLastAssignment = (learner: string, subject: string, skill: string) => `SELECT p.id FROM language_assignments p
  WHERE p.learner_id=${learner} AND p.subject_id=${subject} AND p.skill=${skill}
  ORDER BY p.learning_day DESC,p.id DESC LIMIT 1`;

// Preview Speak artifacts remain readable. They have no supported completion rubric, so after
// their original day they no longer block a versioned assignment. Their payload and status stay intact.
const hasCompletionGate = "(a.skill<>'speak' OR json_extract(a.scenario,'$.assessmentVersion')=1)";

const requiredStepUnsettled = (cutoff: string) => `(l.completed_at IS NULL OR l.completed_at>=${cutoff}
  OR EXISTS(SELECT 1 FROM submissions sub WHERE sub.id=(
    SELECT recent.id FROM submissions recent WHERE recent.learner_id=l.user_id AND recent.lesson_id=l.id
    ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1
  ) AND (sub.status<>'graded' OR sub.graded_at>=${cutoff})))`;

export const journeyUnfinished = (learner: string, subject: string, day: string, cutoff: string) => `EXISTS(
  SELECT 1 FROM language_journeys j WHERE j.learner_id=${learner} AND j.subject_id=${subject}
    AND (j.learning_day>=${day} OR EXISTS(
      SELECT 1 FROM language_journey_steps st JOIN language_assignments a ON a.id=st.assignment_id
      JOIN learning_lessons l ON l.id=a.reader_lesson_id
      WHERE st.journey_id=j.id AND st.optional=0 AND ${requiredStepUnsettled(cutoff)}
    ))
)`;

export function journeySubjectEligibleSql(learner: string, subject: string, day: string, cutoff: string, earlierPrimary = 'NULL') {
  return `NOT (${primaryBeforeLanguages(learner,subject,day,cutoff,earlierPrimary)})
    AND NOT (${journeyUnfinished(learner,subject,day,cutoff)})
    AND NOT EXISTS(SELECT 1 FROM language_assignments a
      WHERE a.learner_id=${learner} AND a.subject_id=${subject} AND a.learning_day>=${day})`;
}

const laneUnfinished = (learner: string, subject: string, skill: string, day: string, cutoff: string) => `EXISTS(
  SELECT 1 FROM language_assignments a LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  WHERE a.id=(${laneLastAssignment(learner, subject, skill)})
    AND (a.learning_day>=${day} OR (${hasCompletionGate} AND coalesce(l.completed_at,a.completed_at,'9999')>=${cutoff}))
)`;

/** Scheduled jobs can be queued when any lane is open. Transport readiness is checked in its lease. */
export function languageSubjectEligibleSql(subject: string, day: string, cutoff: string) {
  const learner = subject+'.learner_id', id = subject+'.id';
  return languageLaneEligibleSql(learner,id,day,cutoff);
}

export function languageLaneEligibleSql(learner: string,id: string,day: string,cutoff: string,earlier = 'NULL') {
  return `NOT (${primaryBeforeLanguages(learner,id,day,cutoff,earlier)})
    AND NOT (${journeyUnfinished(learner,id,day,cutoff)})
    AND EXISTS(SELECT 1 FROM json_each('${skills}') k WHERE NOT (${laneUnfinished(learner,id,'k.value',day,cutoff)}))`;
}

/** Shared by lease read and the assertion in the eventual write batch. */
const languageLaneCtes = (values = '?,?,?,?,?,?', journey = false) => `WITH notebook(learner_id,subject_id,day,cutoff,enabled,earlier_primary_id) AS (VALUES(${values})),
  lane_states AS (
    SELECT k.value AS skill,a.id AS latestAssignmentId,
      CASE
        WHEN a.learning_day>=n.day THEN 'assigned_today'
        WHEN ${primaryBeforeLanguages('n.learner_id','n.subject_id','n.day','n.cutoff','n.earlier_primary_id')} THEN 'initial_incomplete'
        WHEN ${journey
          ? journeyUnfinished('n.learner_id','n.subject_id','n.day','n.cutoff')
          : `a.id IS NOT NULL AND ${hasCompletionGate} AND coalesce(l.completed_at,a.completed_at,'9999')>=n.cutoff`}
          THEN 'prior_incomplete'
        WHEN k.value IN ('read','write') AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'no_source'
        WHEN k.value='listen' AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'audio_unavailable'
        WHEN k.value='speak' AND NOT EXISTS(SELECT 1 FROM json_each(n.enabled) WHERE value=k.value) THEN 'call_unavailable'
        ELSE 'eligible'
      END AS reason
    FROM notebook n CROSS JOIN json_each('${skills}') k
    LEFT JOIN language_assignments a ON a.id=(${laneLastAssignment('n.learner_id','n.subject_id','k.value')})
    LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  )`;

function languageLaneBindings(learner: string, subject: string, day: string, enabled: readonly LanguageSkill[], earlierPrimary:string|null=null) {
  return [learner,subject,day,cutoffFor(day),JSON.stringify(enabled),earlierPrimary];
}

export async function readLanguageLanes(db: EvidenceDb, learner: string, subject: string, day: string, enabled: readonly LanguageSkill[], earlierPrimary:string|null=null, journeyVersion=0) {
  const {results=[]} = await db.prepare(`${languageLaneCtes(undefined,journeyVersion===1)} SELECT * FROM lane_states`)
    .bind(...languageLaneBindings(learner,subject,day,enabled,earlierPrimary)).all<Omit<Lane,'available'>>();
  return results.map(lane=>({...lane,available:lane.reason==='eligible'}));
}

/** Assert the persisted lease still names each lane's current assignment and availability. */
export const languageSnapshotMatchesSql = `json_extract(ai_jobs.context_snapshot,'$.languagePlan.protocol')=1
  AND json_extract(ai_jobs.context_snapshot,'$.languagePlan.subjectId')=ai_jobs.subject_id
  AND json_array_length(ai_jobs.context_snapshot,'$.languagePlan.lanes')=4
  AND NOT EXISTS(
    ${languageLaneCtes(`ai_jobs.learner_id,ai_jobs.subject_id,ai_jobs.learning_day,
      json_extract(ai_jobs.context_snapshot,'$.languagePlan.cutoff'),
      json_array(CASE WHEN json_extract(ai_jobs.context_snapshot,'$.subjects[0].sourceScope') IS NOT 'notebook' THEN 'write' END,
        CASE WHEN json_array_length(ai_jobs.context_snapshot,'$.languagePlan.readingSources')>0 THEN 'read' END,
        CASE WHEN json_type(ai_jobs.context_snapshot,'$.languagePlan.listeningLocale')='text' THEN 'listen' END,
        CASE WHEN json_type(ai_jobs.context_snapshot,'$.languagePlan.speakingLocale')='text' THEN 'speak' END),
      CASE WHEN ai_jobs.dedupe_key LIKE '%${skillSplitKeySuffix}' THEN ai_jobs.ref_id END`)}
    SELECT 1 FROM lane_states current
    LEFT JOIN json_each(ai_jobs.context_snapshot,'$.languagePlan.lanes') old ON json_extract(old.value,'$.skill')=current.skill
    WHERE current.latestAssignmentId IS NOT json_extract(old.value,'$.latestAssignmentId')
       OR current.reason IS NOT json_extract(old.value,'$.reason')
  )`;

export const journeyApplyEligibleSql = journeySubjectEligibleSql('ai_jobs.learner_id','ai_jobs.subject_id','ai_jobs.learning_day',
  "json_extract(ai_jobs.context_snapshot,'$.languagePlan.cutoff')",
  `CASE WHEN ai_jobs.dedupe_key LIKE '%${skillSplitKeySuffix}' THEN ai_jobs.ref_id END`);
