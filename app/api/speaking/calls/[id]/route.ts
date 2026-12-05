import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { speakingAction, speakingCallId } from '../../../../../lib/speaking/contracts';
import { readCall } from '../../../../../lib/speaking/store';
import { readSpeakingResult, saveSpeakingResult } from '../../../../../lib/speaking/results';
import { parseSpeakingRequest, speakRoom } from '../../../../../lib/speaking/http';
import { emptySpeakingEvidence, type SpeakingEvidence } from '../../../../../lib/speaking/evidence';

export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};

async function ownedCall(context:Context) {
  const {id}=await context.params;
  if (!speakingCallId.test(id)) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  const db=storage();
  const user=await getHubUser(db);
  if (!user) throw new ApiError(401,'Cần đăng nhập.');
  const call=await readCall(db,user.id,id);
  if (!call) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  return {db,user,call};
}

export async function GET(_request:Request,context:Context) {
  try {
    const {db,user,call}=await ownedCall(context);
    const saved=await readSpeakingResult(db,user.id,call.id);
    if (saved) return Response.json({id:call.id,phase:'closed',result:saved},{headers:privateHeaders});
    return await speakRoom(user.id,call.id,'status');
  } catch (error) {
    return apiFailure(error,'Chưa mở được cuộc gọi.',privateHeaders);
  }
}

export async function POST(request:Request,context:Context) {
  try {
    const command=await parseSpeakingRequest(request,speakingAction);
    const {db,user,call}=await ownedCall(context);
    if (command.action==='reconnect') return await speakRoom(user.id,call.id,'reconnect',{generation:command.generation,offer:command.offer});
    if (command.action==='playback' || command.action==='captions') return await speakRoom(user.id,call.id,command.action,{generation:command.generation});
    if (command.action==='end') return await speakRoom(user.id,call.id,'end');
    const prior=await readSpeakingResult(db,user.id,call.id);
    if (prior) return Response.json({result:prior},{headers:privateHeaders});
    if (call.status!=='closed') throw new ApiError(409,'Máy chủ chưa xác nhận cuộc gọi đã kết thúc.');
    const proof=await speakRoom(user.id,call.id,'evidence');
    const {evidence}=proof.ok ? await proof.json() as {evidence?:SpeakingEvidence} : {evidence:undefined};
    const result=await saveSpeakingResult(db,call,evidence ?? emptySpeakingEvidence(),command.answer,command.completeAssignment,new Date());
    return Response.json({result},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa xử lý được cuộc gọi.',privateHeaders);
  }
}
