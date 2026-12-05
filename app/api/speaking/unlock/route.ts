import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { parseSpeakingRequest } from '../../../../lib/speaking/http';
import { correctAdultCode, issueSpeakingGrant } from '../../../../lib/speaking/grant';
import { resolveSpeakingNotebook, speakingReady } from '../../../../lib/speaking/store';

export const dynamic='force-dynamic';
const schema=z.strictObject({subjectId:z.string().regex(/^sub_[0-9a-f]{20}$/),requestId:z.uuid(),adultCode:z.string().min(12).max(128)});

export async function POST(request:Request) {
  try {
    const db=storage();
    const user=await getHubUser(db);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const {subjectId,requestId,adultCode}=await parseSpeakingRequest(request,schema);
    if (!user.profileMode || !speakingReady(env,true) || !env.HOUSEHOLD_LIMITER) throw new ApiError(503,'Chưa mở xác thực cuộc gọi.');
    await resolveSpeakingNotebook(db,user.id,subjectId);
    if (!(await env.HOUSEHOLD_LIMITER.limit({key:'speaking-adult-grant'})).success)
      throw new ApiError(429,'Đã thử xác thực nhiều lần. Hãy đợi rồi thử lại.');
    if (!await correctAdultCode(env.SPEAKING_ADULT_CODE,adultCode)) throw new ApiError(403,'Mã người lớn chưa đúng.');
    const grant=await issueSpeakingGrant(env.PROFILE_COOKIE_SECRET,{learner:user.id,subject:subjectId,request:requestId},
      Date.now(),new URL(request.url).protocol==='https:');
    return Response.json({authorized:true},{headers:{...privateHeaders,'Set-Cookie':grant}});
  } catch (error) {
    return apiFailure(error,'Chưa xác thực được cuộc gọi.',privateHeaders);
  }
}
