import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { ApiError } from '../api-error';
import { privateHeaders } from '../lesson-v2/route-helpers';
import type { EvidenceDb } from '../evidence/submit';
import { revokeOwnerStepUp } from './owner';
import { revokeOwnerCode } from './owner-code';
import { selectionDigest } from './self-declaration-context';
import { profileFromCookie } from '../household';
import { forgetOwnerDevice, presentedDigest } from './owner-device';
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
  const cookies=request.headers.get('cookie');
  const learner=await profileFromCookie(cookies,env.PROFILE_COOKIE_SECRET);
  const selection=await selectionDigest(cookies,env.PROFILE_COOKIE_SECRET);
  const device=await presentedDigest(cookies,env.PROFILE_COOKIE_SECRET);
  // Invalidate each proof before looking for a saved call. A pending admission checks the same proof at INSERT.
  if (selection) await db.prepare('DELETE FROM speaking_declaration_contexts WHERE context_digest=? RETURNING profile_id').bind(selection).first();
  await revokeOwnerCode(db,request,env,selection ?? undefined);
  await forgetOwnerDevice(db,cookies,env.PROFILE_COOKIE_SECRET);
  const permit=await revokeOwnerStepUp(db,cookies,env.PROFILE_COOKIE_SECRET);
  const renewed=device && await db.prepare('DELETE FROM speaking_owner_permits WHERE source_device_hash=? RETURNING permit_hash')
    .bind(device).first<{permit_hash:string}>();
  if (!learner || !env.SPEAKING_ROOM || !(selection || device || permit)) return;
  const open=await db.prepare(`SELECT id FROM speaking_calls WHERE learner_id=? AND owner_permit_hash IN (?,?,?,?)
    AND status='open' AND abandoned_at IS NULL`).bind(learner,selection,device,permit?.hash ?? null,renewed ? renewed.permit_hash : null).first<{id:string}>();
  if (open) await speakRoom(learner,open.id,'end').catch(()=>undefined);
}
