import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { ApiError } from '../api-error';
import { privateHeaders } from '../lesson-v2/route-helpers';
import type { EvidenceDb } from '../evidence/submit';
import { revokeOwnerStepUp } from './owner';
import { revokeOwnerCode } from './owner-code';
import { profileSession } from './profile-access';
import { householdMode, profileFromCookie } from '../household';
import { forgetOwnerDevice } from './owner-device';
import { readBoundedText } from '../mcp/body';
import type { DeliverySummary } from './delivery';

// Match the other local Wrangler auth routes: an unread rejected POST can poison the next request.
export async function drainLocalSpeakingRequest(request:Request) {
  if (env.ENVIRONMENT==='local' && env.APP_ENV==='local' && !request.bodyUsed)
    await request.arrayBuffer().catch(()=>{});
}

export async function parseSpeakingRequest<T>(request:Request,schema:z.ZodType<T>) {
  if (request.headers.get('origin')!==new URL(request.url).origin) {
    await drainLocalSpeakingRequest(request);
    throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
  }
  const text=await readBoundedText(request,20_480);
  if (text===null) throw new ApiError(413,'Gói kết nối quá lớn.');
  let value:unknown;
  try { value=JSON.parse(text); }
  catch { throw new ApiError(400,'Dữ liệu cuộc gọi chưa hợp lệ.'); }
  const parsed=schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400,'Dữ liệu cuộc gọi chưa hợp lệ.');
  return parsed.data;
}

export async function speakRoom(learner:string,id:string,action:string,extra?:{generation?:number;offer?:string;ownerPermit?:string;fromMs?:number;toMs?:number;playback?:{generation:number;fromMs:number;toMs:number}[];delivery?:DeliverySummary}) {
  const binding=env.SPEAKING_ROOM;
  if (!binding) throw new ApiError(503,'Cuộc gọi đang tạm tắt.');
  const room=binding.get(binding.idFromName(id));
  const response=await room.fetch('https://speaking-room.internal/control',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({learner,id,action,...extra}),
  });
  return new Response(response.body,{status:response.status,headers:{
    ...privateHeaders,...(response.status!==204 && {'Content-Type':'application/json'}),
  }});
}

export async function revokeBrowserSpeaking(db:EvidenceDb,request:Request) {
  await revokeOwnerCode(db,request,env);
  if (householdMode(env)==='access') {
    const learner=await profileFromCookie(request.headers.get('cookie'),env.PROFILE_COOKIE_SECRET);
    const session=learner && await profileSession(db,env,learner,request);
    if (learner && session) {
      const open=await db.prepare(`UPDATE speaking_calls SET profile_session_revoked_at=?
        WHERE learner_id=? AND owner_permit_hash=? AND profile_revision IS NOT NULL AND status='open'
        AND profile_session_revoked_at IS NULL RETURNING id`).bind(Date.now(),learner,session).first<{id:string}>();
      await db.prepare(`UPDATE speaking_calls SET profile_session_revoked_at=?
        WHERE learner_id=? AND owner_permit_hash=? AND profile_revision IS NOT NULL
          AND profile_session_revoked_at IS NULL AND profile_session_until>?
        RETURNING id`).bind(Date.now(),learner,session,Date.now()).first();
      if (open) await speakRoom(learner,open.id,'end').catch(()=>undefined);
    }
  }
  // A remembered browser is forgotten too: otherwise the next visit would renew the permit that was just ended.
  await forgetOwnerDevice(db,request.headers.get('cookie'),env.PROFILE_COOKIE_SECRET);
  const revoked=await revokeOwnerStepUp(db,request.headers.get('cookie'),env.PROFILE_COOKIE_SECRET);
  if (!revoked) return;
  const open=await db.prepare("SELECT id FROM speaking_calls WHERE learner_id=? AND owner_permit_hash=? AND status='open' AND abandoned_at IS NULL")
    .bind(revoked.profile,revoked.hash).first<{id:string}>();
  if (open) {
    // The local permit is already revoked. The room must prove provider closure separately.
    await speakRoom(revoked.profile,open.id,'end').catch(()=>undefined);
  }
}
