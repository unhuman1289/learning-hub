import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../../../db/storage';
import { getHubUser } from '../../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../../lib/api-error';
import { privateHeaders } from '../../../../../../lib/lesson-v2/route-helpers';
import { speakingScenario } from '../../../../../../lib/contracts/language-plan';
import { speakingCallId } from '../../../../../../lib/speaking/contracts';
import { fullSpeakingAudioEnabled } from '../../../../../../lib/speaking/profile-access';
import { callReadAllowed, callRequestPermit, callScopeAllowed, profileCallGuard, readCall, scopedCallCredential } from '../../../../../../lib/speaking/store';
import { callAudioFeedback, checkClip, claimSpeakingAudio, FEEDBACK_WINDOW_MS, finishSpeakingAudio,
  MIN_VOICED_MS, readAudioFeedback, segmentsFit } from '../../../../../../lib/speaking/audio-feedback';
import { BadAudioPacket, FULL_AUDIO_GRANT, MAX_CLIP_SEGMENTS, readAudioPacket } from '../../../../../../lib/speaking/audio-packet';
import { speakingDeadlineMs } from '../../../../../../lib/speaking/control';

export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};
const notFound=()=>new ApiError(404,'Không tìm thấy.');
const consentCode='audio_feedback_consent';
const isLocal=(request:Request)=>env.APP_ENV==='local' && env.ENVIRONMENT==='local'
  && ['localhost','127.0.0.1'].includes(new URL(request.url).hostname);
const time=z.int().min(0).max(speakingDeadlineMs);
const body=z.strictObject({requestId:z.uuid(),callMs:time,
  segments:z.array(z.tuple([time,time,time.nullable()])).min(1).max(MAX_CLIP_SEGMENTS)});

async function admitted(request:Request,context:Context) {
  const {id}=await context.params;
  const db=storage();
  const user=await getHubUser(db,request.headers);
  if (!speakingCallId.test(id) || !user?.profileMode || user.role!=='learner') throw notFound();
  const call=await readCall(db,user.id,id);
  if (!call?.owner_permit_hash || !await callReadAllowed(db,env,call,request)) throw notFound();
  return {db,learner:user.id,call};
}

function visibleFeedback(
  db:ReturnType<typeof storage>, learner:string, callId:string, feedback:Awaited<ReturnType<typeof readAudioFeedback>>,
) {
  // A note may quote words from the call. Hold it until the listening answer has been assessed.
  if (feedback?.status!=='done') return feedback;
  return db.prepare('SELECT 1 FROM speaking_history WHERE id=? AND learner_id=?').bind(callId,learner).first()
    .then(saved=>saved ? feedback : null);
}

/** The saved trial feedback of this call (derived text only), or null. */
export async function GET(request:Request,context:Context) {
  try {
    const {db,learner,call}=await admitted(request,context);
    return Response.json({feedback:await visibleFeedback(db,learner,call.id,await readAudioFeedback(db,learner,call.id))},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa đọc được nhận xét.',privateHeaders);
  }
}

/**
 * One request per confirmed closed call with automatic audio consent. The clip is checked, sent once to OpenAI
 * and dropped with this request: it is never written to D1, a queue, a log or an error. Failures, silence and
 * overlap give no feedback rather than a guess; the text-based result of the call is not touched.
 */
export async function POST(request:Request,context:Context) {
  let wav:Uint8Array|undefined;
  try {
    if (request.headers.get('origin')!==new URL(request.url).origin) throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
    const {db,learner,call}=await admitted(request,context);
    const now=Date.now();
    const permit=await callRequestPermit(db,env,call,request);
    if (call.close_only || !fullSpeakingAudioEnabled(env,learner) || !call.profile_revision || call.profile_audio!==FULL_AUDIO_GRANT ||
      !await callScopeAllowed(db,env,call,permit,now)) throw notFound();
    const prior=await readAudioFeedback(db,learner,call.id,now);
    if (prior) return Response.json({feedback:await visibleFeedback(db,learner,call.id,prior)},{headers:privateHeaders});
    if (call.status!=='closed') throw new ApiError(409,'Máy chủ chưa xác nhận cuộc gọi đã kết thúc.');
    if (now>call.deadline_at+FEEDBACK_WINDOW_MS) throw new ApiError(410,'Đã quá thời gian gửi đoạn ghi của cuộc gọi này.');
    const scenario=speakingScenario.safeParse(JSON.parse(call.scenario));
    const apiKey=await scopedCallCredential(env,call);
    if (!scenario.success || !apiKey) throw new ApiError(503,'Nhận xét phát âm đang tạm tắt.');
    const limiter=env.HOUSEHOLD_LIMITER;
    if (!limiter && !isLocal(request)) throw new ApiError(503,'Nhận xét phát âm đang tạm tắt.');
    if (limiter && !(await limiter.limit({key:'speaking-audio:'+learner})).success) throw new ApiError(429,'Thử lại sau ít phút.');
    const packet=await readAudioPacket(request);
    wav=packet.wav;
    const parsed=body.safeParse(packet.metadata);
    const clip=checkClip(wav);
    const maxCallMs=Math.min(speakingDeadlineMs,call.deadline_at-call.started_at);
    if (!parsed.success || !clip || !segmentsFit(parsed.data,clip.ms,maxCallMs)) throw new ApiError(400,'Đoạn ghi chưa hợp lệ.');
    // Claim immediately before the provider call. Both writes use the original call's exact revision and session.
    if (request.signal.aborted) throw new ApiError(400,'Lượt gửi đã dừng.');
    const claimedAt=Date.now();
    if (!await claimSpeakingAudio(db,learner,call.id,parsed.data.requestId,clip.ms,await profileCallGuard(call,claimedAt,true,FEEDBACK_WINDOW_MS),claimedAt)) {
      const raced=await readAudioFeedback(db,learner,call.id);
      if (raced) return Response.json({feedback:await visibleFeedback(db,learner,call.id,raced)},{headers:privateHeaders});
      throw new ApiError(403,'Quyền nhận xét giọng nói vừa thay đổi.',consentCode);
    }
    // The SQL claim fences concurrent POSTs. Check again at dispatch in case withdrawal
    // or a profile switch committed while the claim acknowledgement was on its way back.
    const dispatchAt=Date.now(), guard=await profileCallGuard(call,dispatchAt,true,FEEDBACK_WINDOW_MS);
    const permitted=!!await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.params).first();
    const result=request.signal.aborted || !permitted ? {kind:'failed' as const,usage:{},status:0}
      : clip.voicedMs<MIN_VOICED_MS ? {kind:'abstain' as const,reason:'no_learner_speech' as const,usage:{},status:0}
      : await callAudioFeedback(apiKey,scenario.data.locale,wav,parsed.data,clip.ms,request.signal);
    const finishedAt=Date.now();
    await finishSpeakingAudio(db,learner,call.id,result,await profileCallGuard(call,finishedAt,true),finishedAt,parsed.data.callMs);
    // Counts and outcome only: never the clip, a body, the feedback text or the key.
    console.info(JSON.stringify({component:'speaking-audio-feedback',outcome:result.kind,http:result.status,clipMs:clip.ms,excludedMs:parsed.data.callMs-clip.ms,
      inputTokens:result.usage.input ?? null,outputTokens:result.usage.output ?? null}));
    return Response.json({feedback:await visibleFeedback(db,learner,call.id,await readAudioFeedback(db,learner,call.id))},{headers:privateHeaders});
  } catch (error) {
    if (error instanceof BadAudioPacket) return apiFailure(new ApiError(error.status,
      error.status===413 ? 'Đoạn ghi dài hơn giới hạn.' : 'Đoạn ghi chưa hợp lệ.'),'Chưa gửi được đoạn ghi.',privateHeaders);
    return apiFailure(error,'Chưa gửi được đoạn ghi.',privateHeaders);
  } finally {
    wav?.fill(0);
    if (!request.bodyUsed) void request.body?.cancel().catch(()=>undefined);
  }
}
