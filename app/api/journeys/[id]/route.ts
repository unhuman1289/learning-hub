import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { resolveLearner } from '../../../../lib/access';
import { ApiError,apiFailure } from '../../../../lib/api-error';
import { getHubUser } from '../../../../lib/auth/session';
import { berlinDay } from '../../../../lib/daily-policy';
import { readJourney,setJourneyStepDeferred } from '../../../../lib/lesson-v2/journey';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { findPendingSpeakingCall,readySpeakingLocale } from '../../../../lib/speaking/store';

export const dynamic = 'force-dynamic';
type Context = { params:Promise<{id:string}> };
const patch = z.strictObject({ordinal:z.number().int().min(0).max(2),revision:z.number().int().nonnegative(),deferred:z.boolean()});

async function respond(request:Request,context:Context,write:boolean) {
  try {
    const {id} = await context.params;
    if (!/^jour_[a-f0-9]{20}$/.test(id)) throw new ApiError(404,'Không tìm thấy tình huống.');
    const db = storage();
    const user = await getHubUser(db);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const learner = await resolveLearner(db,user,request,'read_work');
    if (learner instanceof Response) return learner;
    const now = new Date();
    const day = berlinDay(now);
    if (write) {
      if (user.id!==learner) throw new ApiError(403,'Chỉ người học có thể đổi bước tùy chọn.');
      const parsed = patch.safeParse(await request.json().catch(()=>null));
      if (!parsed.success) throw new ApiError(400,'Thay đổi bước học không hợp lệ.');
      const {ordinal,revision,deferred} = parsed.data;
      await setJourneyStepDeferred(db,learner,id,ordinal,revision,deferred,now,day);
    }
    const journey = await readJourney(db,learner,id,day,async subject=>user.id===learner && !await findPendingSpeakingCall(db,learner)
      ? readySpeakingLocale(db,env,learner,subject) : null);
    if (!journey) throw new ApiError(404,'Không tìm thấy tình huống.');
    return Response.json(journey,{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được tình huống.',privateHeaders);
  }
}

export function GET(request:Request,context:Context) { return respond(request,context,false); }
export function PATCH(request:Request,context:Context) { return respond(request,context,true); }
