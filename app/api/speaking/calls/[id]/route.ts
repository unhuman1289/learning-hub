import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { speakingAction, speakingCallId } from '../../../../../lib/speaking/contracts';
import { readCall } from '../../../../../lib/speaking/store';
import { readSpeakingResult, saveSpeakingResult } from '../../../../../lib/speaking/results';
import { parseSpeakingRequest, speakRoom } from '../../../../../lib/speaking/http';
import { validSpeakingGrant } from '../../../../../lib/speaking/grant';
import { type SpeakingEvidence } from '../../../../../lib/speaking/evidence';

export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};

async function callOwner(context:Context) {
  const {id}=await context.params;
  if (!speakingCallId.test(id)) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  const db=storage();
  const user=await getHubUser(db);
  if (!user) throw new ApiError(401,'Cần đăng nhập.');
  return {db,user,id};
}

async function ownedCall(request:Request,{db,user,id}:Awaited<ReturnType<typeof callOwner>>,allowStop=false) {
  const call=await readCall(db,user.id,id);
  if (!call) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  if (user.profileMode && !allowStop && !await validSpeakingGrant(env.PROFILE_COOKIE_SECRET,request.headers.get('cookie'),
    {learner:user.id,subject:call.subject_id,request:call.request_id},Date.now()))
    throw new ApiError(403,'Xác thực người lớn trước khi mở cuộc gọi.');
  return {db,user,call};
}

export async function GET(request:Request,context:Context) {
  try {
    const owner=await callOwner(context);
    const {id,db,user}=owner;
    const saved=await readSpeakingResult(db,user.id,id);
    if (saved) return Response.json({id,phase:'closed',result:saved},{headers:privateHeaders});
    const {call}=await ownedCall(request,owner);
    return await speakRoom(user.id,call.id,'status');
  } catch (error) {
    return apiFailure(error,'Chưa mở được cuộc gọi.',privateHeaders);
  }
}

export async function POST(request:Request,context:Context) {
  try {
    const command=await parseSpeakingRequest(request,speakingAction);
    const {db,user,call}=await ownedCall(request,await callOwner(context),command.action==='end');
    if (command.action==='reconnect') return await speakRoom(user.id,call.id,'reconnect',{generation:command.generation,offer:command.offer});
    if (command.action==='playback') return await speakRoom(user.id,call.id,'playback',{generation:command.generation,fromMs:command.fromMs,toMs:command.toMs});
    if (command.action==='captions') return await speakRoom(user.id,call.id,'captions',{generation:command.generation});
    if (command.action==='end') return await speakRoom(user.id,call.id,'end',{playback:command.playback});
    const prior=await readSpeakingResult(db,user.id,call.id);
    if (prior) return Response.json({result:prior},{headers:privateHeaders});
    if (call.status!=='closed') throw new ApiError(409,'Máy chủ chưa xác nhận cuộc gọi đã kết thúc.');
    const proof=await speakRoom(user.id,call.id,'evidence');
    if (proof.status===410) throw new ApiError(410,'Đã hết thời gian lưu lượt luyện. Hãy bắt đầu một lượt mới.');
    if (!proof.ok) throw new ApiError(503,'Chưa đọc được bằng chứng. Hãy thử lưu lại.');
    const {evidence}=await proof.json() as {evidence?:SpeakingEvidence};
    if (!evidence) throw new ApiError(503,'Chưa đọc được bằng chứng. Hãy thử lưu lại.');
    const result=await saveSpeakingResult(db,call,evidence,command.answer,command.completeAssignment,new Date());
    return Response.json({result},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa xử lý được cuộc gọi.',privateHeaders);
  }
}
