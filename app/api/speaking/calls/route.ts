import { env } from 'cloudflare:workers';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { startSpeakingInput } from '../../../../lib/speaking/contracts';
import { admitSpeakingCall, findExpiredOpenCall, resolveSpeakingNotebook, speakingReady } from '../../../../lib/speaking/store';
import { listSpeakingResults } from '../../../../lib/speaking/results';
import { validSpeakingGrant } from '../../../../lib/speaking/grant';
import { parseSpeakingRequest, speakRoom } from '../../../../lib/speaking/http';

export const dynamic='force-dynamic';
const signIn=()=>Response.json({error:'Cần đăng nhập.'},{status:401,headers:privateHeaders});

export async function GET(request:Request) {
  try {
    const db=storage();
    const user=await getHubUser(db);
    if (!user) return signIn();
    const subject=new URL(request.url).searchParams.get('subject');
    if (!subject || !/^sub_[0-9a-f]{20}$/.test(subject)) throw new ApiError(404,'Không tìm thấy sổ.');
    return Response.json({history:await listSpeakingResults(db,user.id,subject)},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được nhận xét luyện nói.',privateHeaders);
  }
}

export async function POST(request:Request) {
  try {
    const db=storage();
    const user=await getHubUser(db);
    if (!user) return signIn();
    const input=await parseSpeakingRequest(request,startSpeakingInput);
    if (!speakingReady(env,user.profileMode)) throw new ApiError(503,'Cuộc gọi đang tạm tắt.');
    const now=Date.now();
    if (user.profileMode && !await validSpeakingGrant(env.PROFILE_COOKIE_SECRET,request.headers.get('cookie'),
      {learner:user.id,subject:input.subjectId,request:input.requestId},now,true))
      throw new ApiError(403,'Xác thực người lớn trước khi gọi.');
    const expired=await findExpiredOpenCall(db,user.id,now);
    if (expired) {
      await resolveSpeakingNotebook(db,user.id,input.subjectId);
      // A room may never have received the initial request. Only the room can safely clear the reservation.
      const state=await speakRoom(user.id,expired.id,'status');
      if (!state.ok) return state;
    }
    const {call,created}=await admitSpeakingCall(db,env,user.id,input,now);
    if (!created) {
      const state=await speakRoom(user.id,call.id,'status');
      if (!state.ok || (await state.clone().json() as {generation?:number}).generation!==0 || call.status!=='open') return state;
    }
    return await speakRoom(user.id,call.id,'connect',{generation:0,offer:input.offer});
  } catch (error) {
    return apiFailure(error,'Chưa bắt đầu được cuộc gọi.',privateHeaders);
  }
}
