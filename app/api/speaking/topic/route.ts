import { env } from 'cloudflare:workers';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { practiceTopic } from '../../../../lib/speaking/contracts';
import { berlinDay } from '../../../../lib/daily-policy';
import { canStartSpeaking,resolveSpeakingNotebook, speakingReady } from '../../../../lib/speaking/store';

export const dynamic='force-dynamic';
export async function GET(request:Request) {
  try {
    const id=new URL(request.url).searchParams.get('subject');
    if (!id || !/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404,'Không tìm thấy sổ.');
    const db=storage();
    const user=await getHubUser(db);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const notebook=await resolveSpeakingNotebook(db,user.id,id);
    const {criteria,...scenario}=practiceTopic(notebook.locale);
    void criteria;
    return Response.json({subjectId:id,completedAt:null,assessmentAvailable:true,scenario,callAvailable:new URL(request.url).searchParams.get('preflight')==='1'
      ? await canStartSpeaking(db,env,user.id,berlinDay()) : speakingReady(env)},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được chủ đề tự chọn.',privateHeaders);
  }
}
