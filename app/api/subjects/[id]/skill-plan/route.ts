import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure, ApiError } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { readRequestedLanguagePlan, requestLanguagePlan } from '../../../../../lib/ai-jobs/request-language-plan';
import { requestGoalDailyPlan, usesGoalDailyRequest } from '../../../../../lib/ai-jobs/request-daily-plan';
import { languageRequestSubjectSql } from '../../../../../lib/ai-jobs/language-eligibility';
import { berlinDay, nextBerlinCutoff } from '../../../../../lib/daily-policy';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{id:string}> };

async function respond(req:Request, context:Context, write:boolean) {
  try {
    const db=storage();
    const user=await getHubUser(db);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    if (write && req.headers.get('origin')!==new URL(req.url).origin) throw new ApiError(403,'Không gửi được từ trang này.');
    const {id}=await context.params;
    if (!/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404,'Không tìm thấy sổ.');
    // Deliberately self only: viewing a child's or another learner's notebook does not grant writes.
    const now=new Date();
    const learningDay=berlinDay(now);
    if (await usesGoalDailyRequest(db,env,user.id,id,learningDay) && await db.prepare(`SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
      WHERE s.learner_id=? AND s.id=? AND ${languageRequestSubjectSql}`).bind(user.id,id).first()) {
      const receipt=await requestGoalDailyPlan(db,env,user.id,id,now,write);
      const plan=receipt && ('skills' in receipt ? receipt : {id:receipt.id,status:receipt.status==='prepared' ? 'leased' : receipt.status,learningDay,lessonIds:receipt.lessonIds,
        journeyVersion:0,journeyId:null,skills:[],blocked:[],unavailableIds:[]});
      return Response.json({plan,learningDay,nextCutoff:nextBerlinCutoff(learningDay)},{headers:privateHeaders});
    }
    const plan=write ? await requestLanguagePlan(db,env,user.id,id,now) : await readRequestedLanguagePlan(db,user.id,id,now,env);
    return Response.json({plan,learningDay,nextCutoff:nextBerlinCutoff(learningDay)},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa kiểm tra được lượt soạn bài theo kỹ năng.',privateHeaders);
  }
}
export function GET(req:Request, context:Context) { return respond(req,context,false); }
export function POST(req:Request, context:Context) { return respond(req,context,true); }
