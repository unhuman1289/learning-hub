import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../../../db/storage';
import { getHubUser } from '../../../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../../../lib/api-error';
import { privateHeaders } from '../../../../../../lib/lesson-v2/route-helpers';
import { readBoundedText } from '../../../../../../lib/mcp/body';
import { speakingScenario } from '../../../../../../lib/contracts/language-plan';
import { speakingCallId } from '../../../../../../lib/speaking/contracts';
import { drainLocalSpeakingRequest } from '../../../../../../lib/speaking/http';
import { ownerEligible, ownerPilot } from '../../../../../../lib/speaking/owner';
import { callReadAllowed, readCall, scopedCallCredential, speakingQuota } from '../../../../../../lib/speaking/store';
import { audioConsentCurrent, audioFeedbackOn, callAudioFeedback, checkClip, claimAudioFeedback, FEEDBACK_WINDOW_MS, finishAudioFeedback,
  MAX_CLIP_BASE64, MAX_CLIP_SEGMENTS, MAX_FEEDBACK_BODY, MIN_VOICED_MS, readAudioFeedback, segmentsFit } from '../../../../../../lib/speaking/audio-feedback';

export const dynamic='force-dynamic';
type Context={params:Promise<{id:string}>};
const notFound=()=>new ApiError(404,'Không tìm thấy.');
const consentCode='audio_feedback_consent';
const isLocal=(request:Request)=>env.APP_ENV==='local' && env.ENVIRONMENT==='local'
  && ['localhost','127.0.0.1'].includes(new URL(request.url).hostname);
const body=z.strictObject({requestId:z.uuid(),audio:z.string().min(1).max(MAX_CLIP_BASE64),
  segments:z.array(z.strictObject({atMs:z.int().min(0),afterPartnerMs:z.int().min(0).max(3_600_000).nullable()})).min(1).max(MAX_CLIP_SEGMENTS)});

/**
 * Everything except the clip: the pilot profile with the kill switch naming it, its own closed owner call within the
 * window, a current permit of this browser, and both consents (Speaking and the separate audio one). Every other
 * profile, and every deployment without the switch, gets the same 404.
 */
async function admitted(request:Request,context:Context) {
  const {id}=await context.params;
  const db=storage();
  const pilot=ownerPilot(env);
  const user=await getHubUser(db);
  if (!speakingCallId.test(id) || speakingQuota(env) || !audioFeedbackOn(env,pilot) || !user?.profileMode || user.id!==pilot.profile
    || !await ownerEligible(db,pilot,env)) throw notFound();
  const call=await readCall(db,user.id,id);
  if (!call?.owner_permit_hash || call.subject_id!==pilot.subject) throw notFound();
  if (!await callReadAllowed(db,env,call,request.headers.get('cookie'))) throw new ApiError(403,'Hãy xác minh lại để mở cuộc gọi.');
  if (!await audioConsentCurrent(db,pilot)) throw new ApiError(403,'Nhận xét phát âm đang tắt trong Cài đặt Bài Nói.',consentCode);
  return {db,pilot,call};
}

/** The saved trial feedback of this call (derived text only), or null. */
export async function GET(request:Request,context:Context) {
  try {
    const {db,pilot,call}=await admitted(request,context);
    return Response.json({feedback:await readAudioFeedback(db,pilot.profile,call.id)},{headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa đọc được nhận xét.',privateHeaders);
  }
}

/**
 * One request per call, after the person confirmed it on the result screen. The clip is checked, sent once to OpenAI
 * and dropped with this request: it is never written to D1, a queue, a log or an error. Failures, silence and
 * overlap give no feedback rather than a guess; the text-based result of the call is not touched.
 */
export async function POST(request:Request,context:Context) {
  try {
    if (request.headers.get('origin')!==new URL(request.url).origin) throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
    const {db,pilot,call}=await admitted(request,context);
    const now=Date.now();
    const prior=await readAudioFeedback(db,pilot.profile,call.id,now);
    if (prior) return Response.json({feedback:prior},{headers:privateHeaders});
    if (call.status!=='closed') throw new ApiError(409,'Máy chủ chưa xác nhận cuộc gọi đã kết thúc.');
    if (now>call.deadline_at+FEEDBACK_WINDOW_MS) throw new ApiError(410,'Đã quá thời gian gửi đoạn ghi của cuộc gọi này.');
    const scenario=speakingScenario.safeParse(JSON.parse(call.scenario));
    const apiKey=await scopedCallCredential(env,call);
    if (!scenario.success || !apiKey) throw new ApiError(503,'Nhận xét phát âm đang tạm tắt.');
    const limiter=env.HOUSEHOLD_LIMITER;
    if (!limiter && !isLocal(request)) throw new ApiError(503,'Nhận xét phát âm đang tạm tắt.');
    if (limiter && !(await limiter.limit({key:'speaking-audio:'+pilot.account})).success) throw new ApiError(429,'Thử lại sau ít phút.');
    const text=await readBoundedText(request,MAX_FEEDBACK_BODY);
    if (text===null) throw new ApiError(413,'Đoạn ghi dài hơn giới hạn.');
    let parsed;
    try { parsed=body.safeParse(JSON.parse(text)); } catch { parsed=null; }
    const clip=parsed?.success ? checkClip(parsed.data.audio) : null;
    if (!parsed?.success || !clip || !segmentsFit(parsed.data.segments,clip.ms)) throw new ApiError(400,'Đoạn ghi chưa hợp lệ.');
    // Mostly silence: no provider request and no feedback, but the call's one request is used.
    if (clip.voicedMs<MIN_VOICED_MS) {
      if (await claimAudioFeedback(db,pilot,call.id,parsed.data.requestId,clip.ms,now))
        await finishAudioFeedback(db,pilot,call.id,{kind:'abstain',reason:'no_learner_speech',usage:{}},now);
      return Response.json({feedback:await readAudioFeedback(db,pilot.profile,call.id)},{headers:privateHeaders});
    }
    if (!await claimAudioFeedback(db,pilot,call.id,parsed.data.requestId,clip.ms,now)) {
      const raced=await readAudioFeedback(db,pilot.profile,call.id);
      if (raced) return Response.json({feedback:raced},{headers:privateHeaders});
      throw new ApiError(403,'Nhận xét phát âm đang tắt trong Cài đặt Bài Nói.',consentCode);
    }
    const result=await callAudioFeedback(apiKey,scenario.data.locale,parsed.data.audio,parsed.data.segments);
    await finishAudioFeedback(db,pilot,call.id,result);
    // Counts and outcome only: never the clip, a body, the feedback text or the key.
    console.info(JSON.stringify({component:'speaking-audio-feedback',outcome:result.kind,http:result.status,clipMs:clip.ms,
      inputTokens:result.usage.input ?? null,outputTokens:result.usage.output ?? null}));
    return Response.json({feedback:await readAudioFeedback(db,pilot.profile,call.id)},{headers:privateHeaders});
  } catch (error) {
    await drainLocalSpeakingRequest(request);
    return apiFailure(error,'Chưa gửi được đoạn ghi.',privateHeaders);
  }
}
