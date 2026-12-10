import {ApiError} from '../api-error.ts';
import type {EvidenceDb} from '../evidence/submit.ts';
import {berlinDay} from '../daily-policy.ts';
import {readSkillSplitTarget,skillSplitKeySuffix} from './language-eligibility.ts';
import {enqueue,type QueueBindings} from './queue.ts';
import {goalWriterForOwnedDailyBook} from './goal-policy.ts';
export const manualRequestId=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function readManualPlan(db:EvidenceDb,learnerId:string,requestId:string){
 if(!manualRequestId.test(requestId))throw new ApiError(400,'Mã lượt không hợp lệ.');
 return db.prepare(`SELECT j.id,j.status FROM ai_jobs j JOIN daily_manual_requests r ON r.job_id=j.id AND r.learner_id=j.learner_id
   WHERE r.learner_id=? AND r.request_id=?
   UNION ALL SELECT id,status FROM ai_jobs WHERE learner_id=? AND kind='plan' AND purpose='daily' AND dedupe_key LIKE ?
   LIMIT 1`).bind(learnerId,requestId,learnerId,'%:manual:'+requestId).first<{id:string;status:string}>();
}
export async function createManualPlan(db:EvidenceDb,bindings:QueueBindings,learnerId:string,requestId:string,subjectId?:string,now=new Date(),splitSkills=false){
 const saved=await readManualPlan(db,learnerId,requestId);if(saved)return {...saved,created:false};
 let selected=subjectId;
 if(selected){
  if(!await db.prepare("SELECT id FROM subjects WHERE id=? AND learner_id=? AND status='active' AND system_kind IS NOT 'explore'").bind(selected,learnerId).first())throw new ApiError(404,'Không tìm thấy sổ đủ điều kiện soạn bài.');
 }else{
  const {results=[]}=await db.prepare("SELECT id FROM subjects WHERE learner_id=? AND status='active' AND system_kind IS NOT 'explore' ORDER BY id LIMIT 2").bind(learnerId).all<{id:string}>();
  if(results.length!==1)throw new ApiError(400,results.length?'Cần chọn sổ khi người học có nhiều sổ đủ điều kiện soạn bài.':'Người học chưa có sổ đủ điều kiện soạn bài.');
  selected=results[0].id;
 }
 let skillSplitPrimary:string|undefined;
 const day=berlinDay(now);
 const goalWriter=await goalWriterForOwnedDailyBook(db,bindings,day,learnerId,selected);
 const goalSlot=splitSkills && !goalWriter && await db.prepare(`SELECT 1 FROM ai_jobs WHERE learner_id=? AND subject_id=?
   AND learning_day=? AND kind='plan' AND purpose='daily' AND trigger='scheduled' AND assignment_protocol=1`).bind(learnerId,selected,day).first();
 const newWriter=goalWriter || goalSlot;
 if(splitSkills && !newWriter) {
  if(!subjectId) throw new ApiError(400,'Cần chọn sổ ngôn ngữ để giao bài theo kỹ năng.');
  const target=await readSkillSplitTarget(db,learnerId,subjectId,day);
  if(!target) throw new ApiError(409,'Lượt tách kỹ năng chỉ dành cho sổ chưa có bài theo kỹ năng và còn bài chính từ ngày trước.');
  skillSplitPrimary=target.id;
 }
 const job = await enqueue(db,bindings,{learnerId,subjectId:selected,kind:'plan',purpose:'daily',manualRunId:requestId,skillSplitPrimary},now);
 if (!job.id) return job;
 if(splitSkills && !newWriter && !job.created) {
  const existing=await db.prepare('SELECT dedupe_key FROM ai_jobs WHERE id=? AND learner_id=?').bind(job.id,learnerId).first<{dedupe_key:string}>();
  if(!existing?.dedupe_key.endsWith(skillSplitKeySuffix)) throw new ApiError(409,'Sổ đã có lượt soạn hôm nay. Không tạo lượt trùng.');
 }
 const alias = await db.prepare(`INSERT OR IGNORE INTO daily_manual_requests(learner_id,request_id,job_id)
   SELECT learner_id,?,id FROM ai_jobs WHERE id=? AND learner_id=? AND dedupe_key NOT LIKE '%:manual:%'`)
   .bind(requestId,job.id,learnerId).run();
 if (alias.meta.changes) return job;
 const recorded = await readManualPlan(db,learnerId,requestId);
 return recorded && recorded.id!==job.id ? {...recorded,created:false} : job;
}
