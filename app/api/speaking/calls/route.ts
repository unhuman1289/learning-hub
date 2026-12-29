import { env } from 'cloudflare:workers';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { startSpeakingInput } from '../../../../lib/speaking/contracts';
import { admitSpeakingCall, findExpiredOpenCall, currentOwnerPermit, resolveSpeakingNotebook, speakingAccess } from '../../../../lib/speaking/store';
import { profileIdentity, profileStartScope } from '../../../../lib/speaking/profile-access';
import { OWNER_STEP_UP_CODE } from '../../../../lib/speaking/owner';
import { listSpeakingResults } from '../../../../lib/speaking/results';
import { drainLocalSpeakingRequest, parseSpeakingRequest, speakRoom } from '../../../../lib/speaking/http';

export const dynamic='force-dynamic';
const signIn=()=>Response.json({error:'Cần đăng nhập.'},{status:401,headers:privateHeaders});

export async function GET(request:Request) {
  try {
    const db=storage();
    const user=await getHubUser(db,request.headers);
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
    const user=await getHubUser(db,request.headers);
    if (!user) return signIn();
    if (!user.profileMode || user.role!=='learner') {
      await drainLocalSpeakingRequest(request);
      throw new ApiError(403,'Hãy mở hồ sơ của bạn để gọi.');
    }
    const input=await parseSpeakingRequest(request,startSpeakingInput);
    const access=await speakingAccess(db,env,user.id);
    if (!env.SPEAKING_ROOM || !access) throw new ApiError(503,'Cuộc gọi đang tạm tắt.');
    // The durable grant still needs a personal session for the profile opening this call.
    const identity=access.revision ? await profileIdentity(db,env,user.id,request) : null;
    if (access.revision && identity && input.scope!==await profileStartScope(env,user.id,identity,input.subjectId,access.revision)) {
      await resolveSpeakingNotebook(db,user.id,input.subjectId);
      throw new ApiError(403,'Hãy mở lại bài Nói để kiểm tra quyền gọi.',OWNER_STEP_UP_CODE);
    }
    const permit=access.revision ? identity?.session : await currentOwnerPermit(db,env,user.id,request.headers.get('cookie'));
    if (access.owner && !permit) throw new ApiError(403,'Hãy mở Cài đặt Bài Nói.',OWNER_STEP_UP_CODE);
    const now=Date.now();
    const expired=await findExpiredOpenCall(db,user.id,now);
    if (expired) {
      await resolveSpeakingNotebook(db,user.id,input.subjectId);
      // A room may never have received the initial request. Only the room can safely clear the reservation.
      const state=await speakRoom(user.id,expired.id,'end');
      if (!state.ok) return state;
    }
    const {call,created}=await admitSpeakingCall(db,env,user.id,input,now,{permit,identity,expectedRevision:access.revision ?? null});
    if (!created) {
      const state=await speakRoom(user.id,call.id,'status',permit ? {ownerPermit:permit} : undefined);
      if (!state.ok || (await state.clone().json() as {generation?:number}).generation!==0 || call.status!=='open') return state;
    }
    return await speakRoom(user.id,call.id,'connect',{generation:0,offer:input.offer,...(permit && {ownerPermit:permit})});
  } catch (error) {
    return apiFailure(error,'Chưa bắt đầu được cuộc gọi.',privateHeaders);
  }
}
