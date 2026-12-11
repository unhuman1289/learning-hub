import { z } from 'zod/v4';
import { storage } from '../../../../../db/storage';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure } from '../../../../../lib/api-error';
import { privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { env } from 'cloudflare:workers';
import { berlinDay } from '../../../../../lib/daily-policy';
import { findPendingSpeakingCall, speakingDay } from '../../../../../lib/speaking/store';
import { parseSpeakingRequest, speakRoom } from '../../../../../lib/speaking/http';

export const dynamic='force-dynamic';
const json=(value:unknown,status=200)=>Response.json(value,{status,headers:privateHeaders});

async function pending(request?:Request) {
  try {
    const db=storage();
    const user=await getHubUser(db);
    if (!user) return json({error:'Cần đăng nhập.'},401);
    if (request) await parseSpeakingRequest(request,z.strictObject({action:z.literal('end')}));
    const call=await findPendingSpeakingCall(db,user.id);
    // Today's own count and cap, only for a profile with Speaking access, so the page can show it before the mic.
    if (!call) {
      const today=await speakingDay(db,env,user.id,berlinDay());
      return json({pending:false,...(today && {today})});
    }
    // Ask the original room to reconcile. Never rewrite a provider-unknown row or create a new call.
    const response=await speakRoom(user.id,call.id,request ? 'end' : 'status');
    if (!response.ok) return response;
    const state=await response.json() as {phase:string;canClose?:boolean};
    return json({pending:state.phase!=='closed',uncertain:state.phase==='uncertain',canClose:state.canClose===true});
  } catch(error) {
    return apiFailure(error,'Chưa kiểm tra được cuộc gọi cũ.',privateHeaders);
  }
}

export function GET() { return pending(); }
export function POST(request:Request) { return pending(request); }
