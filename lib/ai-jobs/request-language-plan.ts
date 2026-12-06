import { ApiError } from '../api-error.ts';
import { aiSubjectEnabled } from '../ai-controls.ts';
import { languageSkill, type LanguageSkill } from '../contracts/language-plan.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { languageRequestSubjectSql, readLanguageLanes, readSkillSplitTarget } from './language-eligibility.ts';
import { enqueue, type QueueBindings } from './queue.ts';

const scope = `SELECT s.status FROM subjects s JOIN user u ON u.id=s.learner_id
  WHERE s.id=? AND s.learner_id=? AND ${languageRequestSubjectSql}`;

async function notebook(db: EvidenceDb, learner: string, subject: string) {
  const result = await db.prepare(scope).bind(subject, learner).first<{status:string}>();
  if (!result) throw new ApiError(404, 'Không tìm thấy sổ ngôn ngữ.');
  return result;
}

async function current(db: EvidenceDb, learner: string, subject: string, day: string) {
  const row = await db.prepare(`SELECT j.id, j.status, json_extract(j.outcome,'$.languagePlan.lanes') AS lanes, (
    SELECT json_group_array(a.skill) FROM language_assignments a
    WHERE a.learner_id=j.learner_id AND a.subject_id=j.subject_id AND a.learning_day=j.learning_day AND a.job_id=j.id
  ) AS saved FROM ai_jobs j WHERE j.learner_id=? AND j.subject_id=? AND j.learning_day=?
    AND j.kind='plan' AND j.purpose='daily' AND j.language_plan=1 ORDER BY j.created_at,j.id LIMIT 1`)
    .bind(learner,subject,day).first<{id:string;status:string;saved:string;lanes:string|null}>();
  if(!row)return null;
  const reported = JSON.parse(row.lanes ?? '[]') as {skill:LanguageSkill;status:string;reason:string}[];
  const blocked = reported.filter(lane=>lane.status==='ineligible' && ['no_source','audio_unavailable','call_unavailable'].includes(lane.reason))
    .map(({skill,reason})=>({skill,reason}));
  return {id:row.id,status:row.status,skills:JSON.parse(row.saved) as LanguageSkill[],blocked};
}

export async function readRequestedLanguagePlan(db: EvidenceDb, learner: string, subject: string, now=new Date()) {
  await notebook(db,learner,subject);
  return current(db,learner,subject,berlinDay(now));
}

/** The notebook/day is the request identity, shared with the nightly and management paths. */
export async function requestLanguagePlan(db: EvidenceDb, env: QueueBindings, learner: string, subject: string, now=new Date()) {
  const {status} = await notebook(db,learner,subject);
  if (status!=='active') throw new ApiError(409,'Sổ chưa sẵn sàng để xin bài.');
  const day = berlinDay(now);
  const existing = await current(db,learner,subject,day);
  if (existing) return existing;
  if (!await aiSubjectEnabled(db,env,subject)) throw new ApiError(503,'Tạm thời chưa mở soạn bài.');
  const earlier = await readSkillSplitTarget(db,learner,subject,day);
  // Only test completion/calendar policy here. Source, audio, call readiness and minutes
  // are determined by the existing planner at lease/apply, not by the browser.
  const lanes = await readLanguageLanes(db,learner,subject,day,languageSkill.options,earlier?.id);
  if (!lanes.some(lane=>lane.available)) {
    const concurrent = await current(db,learner,subject,day);
    if (concurrent) return concurrent;
    throw new ApiError(409,lanes.some(lane=>lane.reason==='initial_incomplete')
      ? 'Sổ đang có bài chính. Bài theo kỹ năng có thể được soạn vào ngày học sau.'
      : 'Các bài theo kỹ năng đang chờ bạn học tiếp. Chưa cần xin bài mới.');
  }
  await enqueue(db,env,{learnerId:learner,subjectId:subject,kind:'plan',purpose:'daily',explicitLanguageRequest:true,
    skillSplitPrimary:earlier?.id},now);
  const saved = await current(db,learner,subject,day);
  if (!saved) throw new ApiError(409,'Chưa xếp được lượt soạn. Hãy xem lại sổ trước khi thử lại.');
  return saved;
}
