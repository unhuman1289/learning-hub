import { berlinDay } from '../daily-policy.ts';
import { isBerlinKnowledgeWeeklyTime } from '../knowledge/weekly-schedule.mjs';
import type { EvidenceDb } from '../evidence/submit.ts';
import { canonicalProfileOwnerAllowlistCte } from './canonical-profile-reachability.ts';
import { finalizedWeeklyPracticeEvidenceSql,previousProfileWeek } from './notebook-memory-evidence.ts';
import { sharedProgressBookSql,sharedProgressPins } from './shared-profile-progress-scope.ts';

const batchLimit=12;
const proof=finalizedWeeklyPracticeEvidenceSql('(SELECT value FROM cutoff)');
const enough=`attempts>=6 AND days BETWEEN 2 AND 7`;

/** One atomic bounded computation from finalized work. The projection is not
 * evidence for authoring; the current read still validates against actual rows. */
export async function recordSharedWeeklyProgress(db:EvidenceDb,scheduled:Date,
    options:{enabled?:boolean;sharedHousehold?:boolean;householdLegacyIds?:string;clock?:()=>Date}={}){
  const actual=(options.clock??(()=>new Date()))();
  if(options.enabled!==true||options.sharedHousehold!==true||!isBerlinKnowledgeWeeklyTime(scheduled)
      ||!Number.isFinite(+actual)||+actual<+scheduled||+actual-+scheduled>=10*60_000)
    return {checked:0,recorded:0};
  const {from,through}=previousProfileWeek(berlinDay(scheduled));
  const when=actual.toISOString();
  const {results=[]}=await db.prepare(`WITH cutoff(value) AS (SELECT ?1), ${canonicalProfileOwnerAllowlistCte},
    candidates AS (
      SELECT s.id,s.learner_id,s.revision FROM subjects s JOIN user u ON u.id=s.learner_id
      LEFT JOIN shared_profile_weekly_progress p ON p.learner_id=s.learner_id AND p.subject_id=s.id
      WHERE ${sharedProgressBookSql} AND (p.week_through IS NULL OR p.week_through<?)
      ORDER BY p.week_through,s.id LIMIT ?
    ), findings AS MATERIALIZED (
      SELECT c.*,(${proof}) AS outcome FROM candidates c JOIN subjects s ON s.id=c.id AND s.learner_id=c.learner_id
    ), numbers AS (
      SELECT id,learner_id,revision,json_extract(outcome,'$[1]') attempts,json_extract(outcome,'$[2]') days,
             json_extract(outcome,'$[4]') correct,json_extract(outcome,'$[5]') partial,json_extract(outcome,'$[6]') incorrect
      FROM findings
    )
    INSERT INTO shared_profile_weekly_progress(subject_id,learner_id,subject_revision,week_from,week_through,checked_at,
      attempts,study_days,correct,partial,incorrect)
    SELECT id,learner_id,revision,?,?,?,
      CASE WHEN ${enough} THEN attempts END, CASE WHEN ${enough} THEN days END,
      CASE WHEN ${enough} THEN correct END, CASE WHEN ${enough} THEN partial END, CASE WHEN ${enough} THEN incorrect END
    FROM numbers WHERE 1
    ON CONFLICT(subject_id) DO UPDATE SET learner_id=excluded.learner_id,subject_revision=excluded.subject_revision,
      week_from=excluded.week_from,week_through=excluded.week_through,checked_at=excluded.checked_at,
      attempts=excluded.attempts,study_days=excluded.study_days,correct=excluded.correct,
      partial=excluded.partial,incorrect=excluded.incorrect
    WHERE excluded.learner_id<>shared_profile_weekly_progress.learner_id OR excluded.week_through>shared_profile_weekly_progress.week_through
    RETURNING attempts`)
      .bind(when,sharedProgressPins(options.householdLegacyIds),through,batchLimit,from,through,from,through,when)
      .all<{attempts:number|null}>();
  return {checked:results.length,recorded:results.filter(row=>row.attempts!==null).length};
}
