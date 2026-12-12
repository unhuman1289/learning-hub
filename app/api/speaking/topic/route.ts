import { env } from 'cloudflare:workers';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { practiceTopic, speakingHints, speakingPracticeAid } from '../../../../lib/speaking/contracts';
import { berlinDay } from '../../../../lib/daily-policy';
import { canReadProfileSpeaking,latestSpeakingCall,ownerCallState,speakingStartBlock,readySpeakingLocale,resolveSpeakingNotebook } from '../../../../lib/speaking/store';

export const dynamic='force-dynamic';
export async function GET(request:Request) {
  try {
    const id=new URL(request.url).searchParams.get('subject');
    if (!id || !/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404,'Không tìm thấy sổ.');
    const db=storage();
    const user=await getHubUser(db,request.headers);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const notebook=await resolveSpeakingNotebook(db,user.id,id);
    const topic=practiceTopic(notebook.locale);
    const {criteria,...scenario}=topic;
    void criteria;
    const ready=user.profileMode && user.role==='learner' && !!await readySpeakingLocale(db,env,user.id,id);
    const owner=user.profileMode && user.role==='learner' ? await ownerCallState(db,env,user.id,request,id) : null;
    const day=berlinDay();
    // Preflight right before the mic: say exactly why a start is refused (setup, today's cap, an open call, or off).
    const setup=owner && !owner.ready ? {reason:'setup' as const} : null;
    const callBlocked=setup ?? (new URL(request.url).searchParams.get('preflight')==='1'
      ? ready ? await speakingStartBlock(db,env,user.id,day) : {reason:'off' as const} : null);
    const callAvailable=ready && !callBlocked;
    const latestCall=user.profileMode && user.role==='learner' && await canReadProfileSpeaking(db,env,user.id,request)
      ? await latestSpeakingCall(db,user.id,id,null,day) : null;
    return Response.json({subjectId:id,completedAt:null,assessmentAvailable:true,completable:true,mode:'roleplay',scenario:{...scenario,hints:speakingHints(topic),aid:speakingPracticeAid(topic)},callAvailable,
      ...(callBlocked && {callBlocked}),...(owner && {owner}),...(latestCall && {latestCall})},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được chủ đề tự chọn.',privateHeaders);
  }
}
