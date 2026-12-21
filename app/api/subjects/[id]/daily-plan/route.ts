import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure, ApiError } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { dailyNotebookRequestScope, readDailyNotebookPlan, requestDailyNotebookPlan, requestGoalDailyPlan, usesGoalDailyRequest } from '../../../../../lib/ai-jobs/request-daily-plan';
import { berlinDay, nextBerlinCutoff } from '../../../../../lib/daily-policy';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
async function respond(req: Request, context: Context, write: boolean) {
  try {
    const db = storage();
    const user = await getHubUser(db);
    if (!user) throw new ApiError(401, 'Cần đăng nhập.');
    if (write && req.headers.get('origin') !== new URL(req.url).origin) throw new ApiError(403, 'Không gửi được từ trang này.');
    const { id } = await context.params;
    if (!/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404, 'Không tìm thấy sổ.');
    const now = new Date();
    const learningDay = berlinDay(now);
    const query = new URL(req.url).searchParams;
    const retryId = write ? query.get('retryOf') : null;
    const retryDay = write ? query.get('learningDay') : null;
    if ((retryId !== null || retryDay !== null) && (!retryId || !/^job_[0-9a-f]{20}$/.test(retryId) || retryDay !== learningDay))
      throw new ApiError(409, 'Yêu cầu thử lại đã đổi. Hãy mở lại sổ.');
    if (await usesGoalDailyRequest(db,env,user.id,id,learningDay)) {
      if (write && (query.getAll('retryOf').length>1 || query.getAll('learningDay').length>1))
        throw new ApiError(409, 'Yêu cầu thử lại đã đổi. Hãy mở lại sổ.');
      const plan = await requestGoalDailyPlan(db,env,user.id,id,now,write,retryId ? {id:retryId,day:learningDay} : undefined);
      return Response.json({plan:plan?.status==='prepared' ? {...plan,status:'leased'} : plan,learningDay,nextCutoff:nextBerlinCutoff(learningDay)}, { headers: privateHeaders });
    }
    if (!write && !await dailyNotebookRequestScope(db, user.id, id)) throw new ApiError(404, 'Không tìm thấy sổ.');
    const plan = write ? await requestDailyNotebookPlan(db, env, user.id, id, now, retryId ? {id:retryId,day:learningDay} : undefined)
      : await readDailyNotebookPlan(db, user.id, id, learningDay);
    return Response.json({plan,learningDay,nextCutoff:nextBerlinCutoff(learningDay)}, { headers: privateHeaders });
  } catch (error) {
    return apiFailure(error, 'Chưa kiểm tra được lượt soạn bài.', privateHeaders);
  }
}
export function GET(req: Request, context: Context) { return respond(req,context,false); }
export function POST(req: Request, context: Context) { return respond(req,context,true); }
