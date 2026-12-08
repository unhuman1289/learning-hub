import { ApiError } from '../api-error.ts';
import { aiSubjectEnabled } from '../ai-controls.ts';
import { languageSkill } from '../contracts/language-plan.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { languageRequestSubjectSql, readLanguageLanes, readSkillSplitTarget } from './language-eligibility.ts';
import { enqueue, type QueueBindings } from './queue.ts';
import { readLanguageDayPlan } from './language-receipt.ts';
import { readySpeakingLocale, type SpeakingBindings } from '../speaking/store.ts';
export { readLanguageDayPlan } from './language-receipt.ts';

const scope = `SELECT s.status FROM subjects s JOIN user u ON u.id=s.learner_id
  WHERE s.id=? AND s.learner_id=? AND ${languageRequestSubjectSql}`;

async function notebook(db: EvidenceDb, learner: string, subject: string) {
  const result = await db.prepare(scope).bind(subject, learner).first<{status:string}>();
  if (!result) throw new ApiError(404, 'Không tìm thấy sổ ngôn ngữ.');
  return result;
}

export async function readRequestedLanguagePlan(db: EvidenceDb, learner: string, subject: string, now=new Date(), env: SpeakingBindings = {}) {
  await notebook(db,learner,subject);
  return readLanguageDayPlan(db,learner,subject,berlinDay(now),await readySpeakingLocale(db,env,learner,subject));
}

/** The notebook/day is the request identity, shared with the nightly and management paths. */
export async function requestLanguagePlan(db: EvidenceDb, env: QueueBindings & SpeakingBindings, learner: string, subject: string, now=new Date()) {
  const {status} = await notebook(db,learner,subject);
  if (status!=='active') throw new ApiError(409,'Sổ chưa sẵn sàng để xin bài.');
  const day = berlinDay(now);
  const callLocale = await readySpeakingLocale(db,env,learner,subject);
  const existing = await readLanguageDayPlan(db,learner,subject,day,callLocale);
  if (existing) return existing;
  if (!await aiSubjectEnabled(db,env,subject)) throw new ApiError(503,'Tạm thời chưa mở soạn bài.');
  const earlier = await readSkillSplitTarget(db,learner,subject,day);
  // Only test completion/calendar policy here. Source, audio, call readiness and minutes
  // are determined by the existing planner at lease/apply, not by the browser.
  const lanes = await readLanguageLanes(db,learner,subject,day,languageSkill.options,earlier?.id);
  if (!lanes.some(lane=>lane.available)) {
    const concurrent = await readLanguageDayPlan(db,learner,subject,day,callLocale);
    if (concurrent) return concurrent;
    throw new ApiError(409,lanes.some(lane=>lane.reason==='initial_incomplete')
      ? 'Sổ đang có bài chính. Bài theo kỹ năng có thể được soạn vào ngày học sau.'
      : 'Các bài theo kỹ năng đang chờ bạn học tiếp. Chưa cần xin bài mới.');
  }
  await enqueue(db,env,{learnerId:learner,subjectId:subject,kind:'plan',purpose:'daily',explicitLanguageRequest:true,
    skillSplitPrimary:earlier?.id},now);
  const saved = await readLanguageDayPlan(db,learner,subject,day,callLocale);
  if (!saved) throw new ApiError(409,'Chưa xếp được lượt soạn. Hãy xem lại sổ trước khi thử lại.');
  return saved;
}
