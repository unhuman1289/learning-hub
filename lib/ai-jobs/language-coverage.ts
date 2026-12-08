import { languageSkill, type LanguageSkill } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

type CoverageRow = {
  skill: LanguageSkill; opportunities: number; offered: number; independent: number; supported: number;
  pending: number; unavailable: number; deferred: number; lastOffered: string | null;
};

/** Seven issued days overlap migration using at most seven old jobs. Never send answers or call feedback. */
export async function readLanguageCoverage(db: EvidenceDb, learner: string, subject: string, day: string) {
  const {results = []} = await db.prepare(`WITH recent AS MATERIALIZED (
    SELECT job_id FROM language_journeys WHERE learner_id=?1 AND subject_id=?2 AND learning_day<?3
    ORDER BY learning_day DESC LIMIT 7
  ), old AS MATERIALIZED (
    SELECT j.id FROM ai_jobs j WHERE j.learner_id=?1 AND j.subject_id=?2 AND j.learning_day<?3
      AND j.kind='plan' AND j.purpose='daily' AND j.language_plan=1 AND j.journey_version=0
      AND j.status='succeeded' AND EXISTS(SELECT 1 FROM language_assignments a WHERE a.job_id=j.id)
    ORDER BY j.learning_day DESC LIMIT 7
  ), window AS MATERIALIZED (
    SELECT job_id FROM recent UNION ALL SELECT id FROM old LIMIT 7
  ), offers AS MATERIALIZED (
    SELECT j.learning_day, json_extract(lane.value,'$.skill') skill, json_extract(lane.value,'$.available') eligible,
      CASE WHEN json_extract(decision.value,'$.status')='ineligible' THEN json_extract(decision.value,'$.reason')
        ELSE json_extract(lane.value,'$.reason') END AS reason,
      a.id,a.completed_at,st.deferred_at,
      CASE WHEN sub.status IN ('grading','deferred','failed') THEN NULL ELSE l.completed_at END AS reader_completed,
      EXISTS(SELECT 1 FROM attempts att
        JOIN submissions sub ON sub.id=att.submission_id AND sub.learner_id=a.learner_id AND sub.lesson_id=a.reader_lesson_id
        JOIN lesson_items item ON item.lesson_id=att.lesson_id AND item.item_id=att.item_id
          AND item.learner_id=a.learner_id AND item.subject_id=a.subject_id AND item.flag IS NULL
        JOIN grades g ON g.id=att.current_grade_id AND g.attempt_id=att.id
        WHERE att.lesson_id=a.reader_lesson_id AND att.learner_id=a.learner_id AND att.subject_id=a.subject_id
          AND att.status='graded' AND att.support='none' AND g.result IN ('correct','partial','incorrect')
          AND (a.skill<>'listen' OR (item.stimulus='audio' AND att.stimulus='audio'))
      ) AS demonstrated,
      (SELECT h.level FROM speaking_history h WHERE h.assignment_id=a.id AND h.learner_id=a.learner_id
        AND h.subject_id=a.subject_id AND h.completed_assignment=1
        ORDER BY h.finished_at DESC,h.id DESC LIMIT 1) AS spoken
    FROM window w JOIN ai_jobs j ON j.id=w.job_id JOIN json_each(j.context_snapshot,'$.languagePlan.lanes') lane
    LEFT JOIN json_each(j.outcome,'$.languagePlan.lanes') decision
      ON json_extract(decision.value,'$.skill')=json_extract(lane.value,'$.skill')
    LEFT JOIN language_assignments a ON a.job_id=j.id AND a.skill=json_extract(lane.value,'$.skill')
      AND a.learner_id=j.learner_id AND a.subject_id=j.subject_id AND a.learning_day=j.learning_day
    LEFT JOIN language_journey_steps st ON st.assignment_id=a.id
    LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
    LEFT JOIN submissions sub ON sub.id=(SELECT recent.id FROM submissions recent WHERE recent.learner_id=a.learner_id
      AND recent.lesson_id=l.id ORDER BY recent.created_at DESC,recent.id DESC LIMIT 1)
  )
  SELECT skill,count(DISTINCT learning_day) FILTER(WHERE eligible=1) opportunities,
    count(DISTINCT learning_day) FILTER(WHERE id IS NOT NULL) offered,
    count(DISTINCT learning_day) FILTER(WHERE demonstrated OR (completed_at IS NOT NULL AND spoken='independent')) independent,
    count(DISTINCT learning_day) FILTER(WHERE completed_at IS NOT NULL AND spoken='assisted') supported,
    count(DISTINCT learning_day) FILTER(WHERE id IS NOT NULL AND coalesce(completed_at,reader_completed,deferred_at) IS NULL) pending,
    count(DISTINCT learning_day) FILTER(WHERE reason IN ('no_source','audio_unavailable','call_unavailable')) unavailable,
    count(DISTINCT learning_day) FILTER(WHERE deferred_at IS NOT NULL) deferred,
    max(learning_day) FILTER(WHERE id IS NOT NULL) lastOffered
  FROM offers GROUP BY skill`).bind(learner,subject,day).all<CoverageRow>();
  return languageSkill.options.map(skill => results.find(row=>row.skill===skill) ??
    {skill,opportunities:0,offered:0,independent:0,supported:0,pending:0,unavailable:0,deferred:0,lastOffered:null});
}
