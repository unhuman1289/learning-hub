import { z } from 'zod/v4';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { env } from 'cloudflare:workers';
import { berlinDay } from '../../../../../lib/daily-policy';
import { canReadProfileSpeaking, callReadAllowed, callRequestPermit, callScopeAllowed, findPendingSpeakingCall, readCallScope, speakingDay } from '../../../../../lib/speaking/store';
import { speakingCallId } from '../../../../../lib/speaking/contracts';
import { parseSpeakingRequest, speakRoom } from '../../../../../lib/speaking/http';

export const dynamic='force-dynamic';
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:privateHeaders});
const closeInput=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('end')}),
  z.strictObject({action:z.literal('retry-close'),callId:z.string().regex(speakingCallId)}),
]);

async function pending(request:Request,end=false) {
  try {
    const db=storage();
    const user=await getHubUser(db,request.headers);
    if (!user) return json({error:'Cần đăng nhập.'},401);
    if (!user.profileMode || user.role!=='learner') return json({error:'Hãy mở hồ sơ của bạn để gọi.'},403);
    const input=end ? await parseSpeakingRequest(request,closeInput) : null;
    const retry=input?.action==='retry-close';
    if (!await canReadProfileSpeaking(db,env,user.id,request))
      return retry ? json({error:'Hãy xác minh lại hồ sơ của bạn.'},403) : json({pending:false});
    const call=await findPendingSpeakingCall(db,user.id);
    const available=async(closureConfirmed=false)=>{
      const today=await speakingDay(db,env,user.id,berlinDay());
      return json({pending:false,...(closureConfirmed && {closureConfirmed}),...(today && {today})});
    };
    if (retry && call?.id!==input.callId) {
      const previous=!call && await readCallScope(db,user.id,input.callId);
      if (previous && (previous.abandoned_at!=null || previous.status==='closed') && await callReadAllowed(db,env,previous,request))
        return available(previous.abandoned_at==null && previous.status==='closed' && !!previous.close_only);
      return json({error:'Lượt gọi cũ đã thay đổi. Hãy mở lại bài Nói.'},404);
    }
    if (!call) return available();
    // Ask the original room to reconcile. Never rewrite a provider-unknown row or create a new call.
    const stored=await readCallScope(db,user.id,call.id);
    if (!stored || !await callReadAllowed(db,env,stored,request))
      return retry ? json({error:'Không tìm thấy cuộc gọi.'},404) : json({pending:false});
    // Undispatched reservations can still use the existing room end path.
    if (stored.deadline_at<=Date.now() && (retry || stored.status==='uncertain' || stored.transport_trace_id)) {
      const expired={pending:true,uncertain:true,expired:true};
      let canRetryClose=false;
      try {
        const response=await speakRoom(user.id,call.id,retry ? 'expired-close' : 'expired-close-status');
        if (response.ok) {
          const state=await response.json() as {pending:boolean;canRetryClose:boolean};
          canRetryClose=state.pending && state.canRetryClose;
        } else if (response.status!==404) {
          console.warn('Speaking expired close',{reason:'room_unavailable'});
        }
      } catch {
        console.warn('Speaking expired close',{reason:'room_unavailable'});
      }
      const blocking=await findPendingSpeakingCall(db,user.id);
      if (blocking) return json({...expired,...(blocking.id===stored.id && canRetryClose && {retryCallId:stored.id})});
      // Only the terminal write of the verified close-only path is proof of recovery.
      const saved=retry && await readCallScope(db,user.id,stored.id);
      return available(!!saved && saved.abandoned_at==null && saved.status==='closed' && !!saved.close_only);
    }
    if (retry) return json({error:'Lượt gọi chưa hết thời gian.'},409);
    const permit=await callRequestPermit(db,env,stored,request);
    if (!end && !await callScopeAllowed(db,env,stored,permit,Date.now()))
      return json({pending:stored.status!=='closed',uncertain:stored.status==='uncertain',canClose:stored.status==='open'});
    const response=await speakRoom(user.id,call.id,end ? 'end' : 'status',permit ? {ownerPermit:permit} : undefined);
    if (!response.ok) return response;
    const state=await response.json() as {phase:string;canClose?:boolean};
    return json({pending:state.phase!=='closed',uncertain:state.phase==='uncertain',canClose:state.canClose===true});
  } catch(error) {
    return apiFailure(error,'Chưa kiểm tra được cuộc gọi cũ.',privateHeaders);
  }
}

export function GET(request:Request) { return pending(request); }
export function POST(request:Request) { return pending(request,true); }
