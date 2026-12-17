import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { maxSpeakingConnections } from '../../../../../lib/speaking/control';
import { speakingAction, speakingCallId } from '../../../../../lib/speaking/contracts';
import { canReconnectSpeaking,callReadAllowed,callScopeAllowed,callRequestPermit,readCall } from '../../../../../lib/speaking/store';
import { completeFromSpeakingResult, readKeptEvidence, readSpeakingResult, saveSpeakingResult } from '../../../../../lib/speaking/results';
import { parseSpeakingRequest, speakRoom } from '../../../../../lib/speaking/http';
import { fullSpeakingAudioEnabled } from '../../../../../lib/speaking/profile-access';
import { FULL_AUDIO_GRANT } from '../../../../../lib/speaking/audio-packet';
import { FEEDBACK_WINDOW_MS } from '../../../../../lib/speaking/audio-feedback';
import { type SpeakingEvidence } from '../../../../../lib/speaking/evidence';

export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};

async function callOwner(request:Request,context:Context) {
  const {id}=await context.params;
  if (!speakingCallId.test(id)) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  const db=storage();
  const user=await getHubUser(db,request.headers);
  if (!user) throw new ApiError(401,'Cần đăng nhập.');
  if (!user.profileMode || user.role!=='learner') throw new ApiError(403,'Hãy mở hồ sơ của bạn để gọi.');
  return {db,user,id};
}

async function ownedCall({db,user,id}:Awaited<ReturnType<typeof callOwner>>) {
  const call=await readCall(db,user.id,id);
  if (!call) throw new ApiError(404,'Không tìm thấy cuộc gọi.');
  return {db,user,id,call};
}

async function audioUploadAllowed(db:ReturnType<typeof storage>,call:NonNullable<Awaited<ReturnType<typeof readCall>>>,permit:string|null) {
  const now=Date.now();
  return !call.close_only && call.profile_audio===FULL_AUDIO_GRANT && fullSpeakingAudioEnabled(env,call.learner_id) &&
    now<=call.deadline_at+FEEDBACK_WINDOW_MS && await callScopeAllowed(db,env,call,permit,now);
}

async function roomState(response:Response,db:ReturnType<typeof storage>,call:NonNullable<Awaited<ReturnType<typeof readCall>>>,permit:string|null) {
  if (!response.ok) return response;
  const state=await response.json() as {phase:string;closeOnly?:boolean};
  return Response.json({...state,fullAudioUploadAllowed:state.phase==='closed' && !state.closeOnly && await audioUploadAllowed(db,call,permit)},
    {headers:privateHeaders});
}

export async function GET(request:Request,context:Context) {
  try {
    const owner=await callOwner(request,context);
    const {id,db,user,call}=await ownedCall(owner);
    const permit=call.owner_permit_hash ? await callRequestPermit(db,env,call,request) : null;
    const scope={...(permit && {ownerPermit:permit})};
    const query=new URL(request.url).searchParams;
    if (query.get('preflight')==='1') {
      const generations=query.getAll('generation');
      let callAvailable=false;
      if (await canReconnectSpeaking(db,env,call,Date.now(),permit)) {
        const status=await speakRoom(user.id,call.id,'status',scope);
        if (status.ok) {
          const current=await status.json() as {phase:string;generation:number;deadlineAt:number};
          // Already-loaded clients omit the query generation. The reconnect POST still checks theirs.
          callAvailable=current.phase==='active' && Number.isInteger(current.generation) &&
            current.generation>0 && current.generation<maxSpeakingConnections &&
            current.deadlineAt>Date.now() &&
            (generations.length===0 || (generations.length===1 && generations[0]===String(current.generation)));
        }
      }
      return Response.json({callAvailable},{headers:privateHeaders});
    }
    if (!await callReadAllowed(db,env,call,request)) throw new ApiError(403,'Hãy xác minh lại để mở cuộc gọi.');
    const saved=await readSpeakingResult(db,user.id,id);
    if (saved) return Response.json({id,phase:'closed',result:saved,fullAudioUploadAllowed:await audioUploadAllowed(db,call,permit)},{headers:privateHeaders});
    if (call.close_only) return Response.json({id,phase:call.status,closeOnly:true},{headers:privateHeaders});
    // Another browser of the same person, or a renewed permit: the state from D1, without touching the live room.
    if (call.owner_permit_hash && !await callScopeAllowed(db,env,call,permit,Date.now()))
      return Response.json({id,phase:call.status,evaluable:call.status==='closed' && !!readKeptEvidence(call.evidence)},{headers:privateHeaders});
    return await roomState(await speakRoom(user.id,call.id,'status',scope),db,call,permit);
  } catch (error) {
    return apiFailure(error,'Chưa mở được cuộc gọi.',privateHeaders);
  }
}

export async function POST(request:Request,context:Context) {
  try {
    const command=await parseSpeakingRequest(request,speakingAction);
    const {db,user,call}=await ownedCall(await callOwner(request,context));
    if (call.close_only && command.action!=='end') {
      if (!await callReadAllowed(db,env,call,request)) throw new ApiError(403,'Hãy xác minh lại để mở cuộc gọi.');
      if (command.action==='result') {
        const saved=await readSpeakingResult(db,user.id,call.id);
        if (saved) return Response.json({result:saved},{headers:privateHeaders});
      }
      throw new ApiError(410,'Lượt này chỉ được đóng.');
    }
    const permit=call.owner_permit_hash ? await callRequestPermit(db,env,call,request) : null;
    const scope={...(permit && {ownerPermit:permit})};
    if (command.action==='result' || command.action==='complete') {
      // Evaluating or completing a finished call reads only what D1 kept: no provider, no microphone. It needs a current
      // permit of this browser for this profile, not the one that started the call.
      if (!await callReadAllowed(db,env,call,request)) throw new ApiError(403,'Hãy xác minh lại để mở cuộc gọi.');
      if (command.action==='complete') {
        if (!await readSpeakingResult(db,user.id,call.id)) throw new ApiError(409,'Hãy xem kết quả trước khi hoàn thành bài.');
        return Response.json({result:await completeFromSpeakingResult(db,user.id,call.id,new Date())},{headers:privateHeaders});
      }
      const prior=await readSpeakingResult(db,user.id,call.id);
      if (prior) return Response.json({result:prior},{headers:privateHeaders});
      if (call.status!=='closed') throw new ApiError(409,'Máy chủ chưa xác nhận cuộc gọi đã kết thúc.');
      let kept=readKeptEvidence(call.evidence);
      if (!kept && (!call.owner_permit_hash || await callScopeAllowed(db,env,call,permit,Date.now()))) {
        // Calls closed before the room kept evidence in D1: ask the room while it still holds it.
        const proof=await speakRoom(user.id,call.id,'evidence',scope);
        if (proof.status===410) throw new ApiError(410,'Đã hết thời gian lưu lượt luyện. Hãy bắt đầu một lượt mới.');
        if (!proof.ok) throw new ApiError(503,'Chưa đọc được bằng chứng. Hãy thử lưu lại.');
        const {evidence}=await proof.json() as {evidence?:SpeakingEvidence};
        if (evidence) kept={proof:evidence};
      }
      if (!kept) throw new ApiError(410,'Không còn dữ liệu đánh giá cho lượt này. Hãy bắt đầu một lượt mới.');
      const result=await saveSpeakingResult(db,call,kept.proof,command.answer,command.completeAssignment,new Date(),kept.delivery ?? null);
      return Response.json({result},{headers:privateHeaders});
    }
    const ownerDenied=!await callScopeAllowed(db,env,call,permit,Date.now());
    if (ownerDenied) {
      // Only a payload-free, close-only path remains after revocation.
      if (command.action==='end' && await callReadAllowed(db,env,call,request)) return roomState(await speakRoom(user.id,call.id,'end'),db,call,null);
      throw new ApiError(403,'Hãy xác minh lại để mở cuộc gọi.');
    }
    if (command.action==='reconnect') {
      if (!await canReconnectSpeaking(db,env,call,Date.now(),permit)) throw new ApiError(409,'Cuộc gọi không còn mở để kết nối lại.');
      return await speakRoom(user.id,call.id,'reconnect',{generation:command.generation,offer:command.offer,...scope});
    }
    if (command.action==='playback') return await speakRoom(user.id,call.id,'playback',{generation:command.generation,fromMs:command.fromMs,toMs:command.toMs,...scope});
    if (command.action==='captions') return await speakRoom(user.id,call.id,'captions',{generation:command.generation,...scope});
    if (command.action==='hint') return await speakRoom(user.id,call.id,'hint',{generation:command.generation,...scope});
    if (command.action==='end') return roomState(await speakRoom(user.id,call.id,'end',
      {playback:command.playback,delivery:command.delivery,...scope}),db,call,permit);
    // Captions are shown only after the result is saved, so they cannot help answer the listening question.
    if (!await readSpeakingResult(db,user.id,call.id)) throw new ApiError(409,'Bản chép lời chỉ hiện sau khi có kết quả.');
    return await speakRoom(user.id,call.id,'transcript',scope);
  } catch (error) {
    return apiFailure(error,'Chưa xử lý được cuộc gọi.',privateHeaders);
  }
}
