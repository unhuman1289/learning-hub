import { languageSkill, type LanguageSkill } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { storedWritingEvidenceSql } from './goal-language-evidence.ts';

type CoverageRow = {
  skill: LanguageSkill; opportunities: number; offered: number; independent: number; supported: number;
  pending: number; unavailable: number; deferred: number; lastOffered: string | null;
};

// Both generations use only the current grade of an owned attempt for a real
// submitted item. A transcript or text replacement is not an audio attempt.
const gradedPractice = `SELECT 1 FROM attempts att
  JOIN submissions sub ON sub.id=att.submission_id AND sub.learner_id=att.learner_id AND sub.lesson_id=att.lesson_id
  JOIN lesson_items item ON item.lesson_id=att.lesson_id AND item.item_id=att.item_id
    AND item.learner_id=att.learner_id AND item.subject_id=att.subject_id AND item.flag IS NULL
  JOIN grades g ON g.id=att.current_grade_id AND g.attempt_id=att.id AND g.superseded_by IS NULL
  WHERE att.learner_id=?1 AND att.subject_id=?2 AND att.status='graded' AND g.result IN ('correct','partial','incorrect')`;

/** Seven issued assignments across contracts in Berlin-day order. No raw answers or feedback. */
export async function readLanguageCoverage(db: EvidenceDb, learner: string, subject: string, day: string, targets?: readonly string[]) {
  const {results = []} = await db.prepare(`WITH window AS MATERIALIZED (
    SELECT j.id,j.learning_day,j.assignment_protocol FROM ai_jobs j
    WHERE j.learner_id=?1 AND j.subject_id=?2 AND j.learning_day<?3 AND j.kind='plan' AND j.purpose='daily' AND j.status='succeeded'
      AND (EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=j.id) OR EXISTS(SELECT 1 FROM goal_assignments a WHERE a.job_id=j.id))
    ORDER BY j.learning_day DESC,j.id DESC LIMIT 7
  ), old AS MATERIALIZED (
    SELECT j.id AS job_id,j.learning_day,json_extract(lane.value,'$.skill') AS skill,
      json_extract(lane.value,'$.available') AS eligible,a.id IS NOT NULL AS offered,
      EXISTS(${gradedPractice} AND att.lesson_id=a.reader_lesson_id AND att.support='none' AND att.tutor_evidence='none'
        AND (a.skill<>'listen' OR (item.stimulus='audio' AND att.stimulus='audio')) AND st.deferred_at IS NULL) OR
        (st.deferred_at IS NULL AND a.completed_at IS NOT NULL AND coalesce(spoken.level='independent',0)) AS demonstrated,
      EXISTS(${gradedPractice} AND att.lesson_id=a.reader_lesson_id AND att.support<>'none'
        AND (a.skill<>'listen' OR (item.stimulus='audio' AND att.stimulus='audio')) AND st.deferred_at IS NULL) OR
        (st.deferred_at IS NULL AND a.completed_at IS NOT NULL AND coalesce(spoken.level='assisted',0)) AS assisted,
      a.id IS NOT NULL AND coalesce(a.completed_at,CASE WHEN sub.status IN ('grading','deferred','failed') THEN NULL ELSE l.completed_at END,st.deferred_at) IS NULL AS pending,
      coalesce(json_extract(decision.value,'$.reason'),json_extract(lane.value,'$.reason')) IN ('no_source','audio_unavailable','call_unavailable') AS unavailable,
      st.deferred_at IS NOT NULL AS deferred
    FROM window w JOIN ai_jobs j ON j.id=w.id JOIN json_each(j.context_snapshot,'$.languagePlan.lanes') lane
    LEFT JOIN json_each(j.outcome,'$.languagePlan.lanes') decision
      ON json_extract(decision.value,'$.skill')=json_extract(lane.value,'$.skill')
    LEFT JOIN language_assignments a ON a.job_id=j.id AND a.skill=json_extract(lane.value,'$.skill')
      AND a.learner_id=j.learner_id AND a.subject_id=j.subject_id AND a.learning_day=j.learning_day
    LEFT JOIN language_journey_steps st ON st.assignment_id=a.id
    LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
    LEFT JOIN submissions sub ON sub.id=(SELECT recent.id FROM submissions recent WHERE recent.learner_id=a.learner_id
      AND recent.lesson_id=l.id ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1)
    LEFT JOIN speaking_history spoken ON spoken.id=(SELECT h.id FROM speaking_history h
      WHERE h.assignment_id=a.id AND h.learner_id=a.learner_id AND h.subject_id=a.subject_id AND h.completed_assignment=1
      ORDER BY h.finished_at DESC,h.id DESC LIMIT 1)
    WHERE w.assignment_protocol=0 AND (?4 IS NULL OR EXISTS(SELECT 1 FROM lesson_items item,json_each(item.skill_ids) skill
      WHERE item.lesson_id=a.reader_lesson_id AND skill.value IN (SELECT value FROM json_each(?4))))
  ), goal_entries AS MATERIALIZED (
    SELECT w.id AS job_id,w.learning_day,a.lesson_id,json_extract(link.value,'$.id') item_id,
      json_extract(link.value,'$.modality') skill,l.completed_at
    FROM window w JOIN goal_assignments a ON a.job_id=w.id AND a.learner_id=?1 AND a.subject_id=?2
    JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
    CROSS JOIN json_each(a.metadata,'$.steps') step CROSS JOIN json_each(step.value,'$.items') link
    WHERE w.assignment_protocol=1 AND (json_extract(link.value,'$.modality')='listen'
      OR (json_extract(link.value,'$.modality') IN ('read','write')
        AND json_extract(link.value,'$.competency')=json_extract(link.value,'$.modality')))
      AND (?4 IS NULL OR json_extract(link.value,'$.skill') IN (SELECT value FROM json_each(?4)))
  ), tracked AS (
    SELECT job_id,learning_day,skill,1 AS eligible,1 AS offered,
      max(EXISTS(${gradedPractice} AND att.lesson_id=e.lesson_id AND att.item_id=e.item_id AND att.support='none' AND att.tutor_evidence='none'
        AND (e.skill<>'listen' OR (item.stimulus='audio' AND att.stimulus='audio'))
        AND (e.skill<>'write' OR ${storedWritingEvidenceSql}))) AS demonstrated,
      max(EXISTS(${gradedPractice} AND att.lesson_id=e.lesson_id AND att.item_id=e.item_id AND att.support<>'none'
        AND (e.skill<>'listen' OR (item.stimulus='audio' AND att.stimulus='audio'))
        AND (e.skill<>'write' OR ${storedWritingEvidenceSql}))) AS assisted,
      (e.completed_at IS NULL OR EXISTS(SELECT 1 FROM submissions sub WHERE sub.id=(SELECT latest.id FROM submissions latest
        WHERE latest.learner_id=?1 AND latest.lesson_id=e.lesson_id ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)
        AND sub.status IN ('grading','deferred','failed'))) AS pending,
      0 AS unavailable,0 AS deferred
    FROM goal_entries e GROUP BY job_id,skill
  ), offers AS (SELECT * FROM old UNION ALL SELECT * FROM tracked)
  SELECT skill,count(DISTINCT job_id) FILTER(WHERE eligible=1) opportunities,
    count(DISTINCT job_id) FILTER(WHERE offered) offered,
    count(DISTINCT job_id) FILTER(WHERE demonstrated) independent,
    count(DISTINCT job_id) FILTER(WHERE assisted AND NOT demonstrated) supported,
    count(DISTINCT job_id) FILTER(WHERE pending) pending,
    count(DISTINCT job_id) FILTER(WHERE unavailable) unavailable,
    count(DISTINCT job_id) FILTER(WHERE deferred) deferred,
    max(learning_day) FILTER(WHERE offered) lastOffered
  FROM offers GROUP BY skill`).bind(learner,subject,day,targets ? JSON.stringify(targets) : null).all<CoverageRow>();
  return languageSkill.options.map(skill => results.find(row=>row.skill===skill) ??
    {skill,opportunities:0,offered:0,independent:0,supported:0,pending:0,unavailable:0,deferred:0,lastOffered:null});
}
