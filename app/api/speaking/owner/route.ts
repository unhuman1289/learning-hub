import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { parseSpeakingRequest, revokeBrowserSpeaking, speakRoom } from '../../../../lib/speaking/http';
import { clearOwnerStepUp, issueOwnerStepUp, OWNER_STEP_UP_MS, ownerEligible, ownerPermitHash, ownerPilot, OwnerScopeChanged } from '../../../../lib/speaking/owner';
import { clearOwnerCode, OWNER_CODE_MS, ownerCodePending, consumeOwnerCode, ownerRecipientHint, sendOwnerCode } from '../../../../lib/speaking/owner-code';
import { clearOwnerDevice, enrollmentGuard, enrollOwner, forgetOwnerDevice, OWNER_DEVICE_COOKIE, ownerDeviceUntil, ownerEnrollment, rememberOwnerDevice,
  renewedDeviceCookie, signInGuard, signOutOwnerEverywhere, touchOwnerDevice } from '../../../../lib/speaking/owner-device';
import { householdSessionKey, readCookie } from '../../../../lib/household';
import { grantOwnerConsent, ownerConsentState, withdrawOwnerConsent } from '../../../../lib/speaking/owner-consent';
import { OWNER_CONSENT_VERSION } from '../../../../lib/speaking/owner-consent-notice';
import { AUDIO_FEEDBACK_VERSION } from '../../../../lib/speaking/audio-feedback-notice';
import { audioConsentState, audioFeedbackOn, grantAudioConsent, withdrawAudioConsent } from '../../../../lib/speaking/audio-feedback';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => new ApiError(404, 'Không tìm thấy.');
const isLocal = (request: Request) => env.APP_ENV === 'local' && env.ENVIRONMENT === 'local'
  && ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);

const stepUpRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('send') }),
  // remember is an explicit opt-in for a private device; it is never assumed.
  z.strictObject({ action: z.literal('verify'), code: z.string().regex(/^\d{6}$/), remember: z.boolean().optional() }),
  // Renew the short permit from a browser signed in earlier. Needs no code, opens no mic.
  z.strictObject({ action: z.literal('resume') }),
  // "Đăng xuất bài Nói trên mọi máy": needs this browser's own permit; only ever removes access.
  z.strictObject({ action: z.literal('sign-out-everywhere') }),
  // "Bật Bài Nói" in Settings: the person agrees to the exact notice shown (its version and hash). Needs this browser's
  // own permit, so choosing the profile alone can never grant it.
  z.strictObject({ action: z.literal('consent'), version: z.literal(OWNER_CONSENT_VERSION), hash: z.string().regex(/^[a-f0-9]{64}$/) }),
  // "Tắt Bài Nói": withdraws consent and ends an open call. Allowed to anyone on the profile; it only removes access.
  z.strictObject({ action: z.literal('withdraw-consent') }),
  // Trial pronunciation feedback: a consent of its own (exact notice), only while Speaking is on and the switch names
  // this profile. Withdrawing it is always allowed.
  z.strictObject({ action: z.literal('audio-consent'), version: z.literal(AUDIO_FEEDBACK_VERSION), hash: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ action: z.literal('withdraw-audio-consent') }),
]);
const endOpenOwnerCall = async (db: ReturnType<typeof storage>, profile: string) => {
  const open = await db.prepare("SELECT id FROM speaking_calls WHERE learner_id=? AND owner_permit_hash IS NOT NULL AND status='open' AND abandoned_at IS NULL")
    .bind(profile).first<{ id: string }>();
  if (open) await speakRoom(profile, open.id, 'end').catch(() => undefined);
};
const scopeChanged = 'Quyền bài Nói vừa thay đổi. Hãy xác minh lại.';
/** Null while the trial switch is off for this deployment: Settings then shows nothing about it. */
const audioFeedbackState = async (db: ReturnType<typeof storage>, pilot: NonNullable<ReturnType<typeof ownerPilot>>) =>
  audioFeedbackOn(env, pilot) ? audioConsentState(db, pilot) : null;

/**
 * Owner-only step-up for the Speaking pilot: e-mail a one-time code to the configured account's verified address,
 * then exchange it on this browser for the 15-minute permit. The response never contains the code or the address.
 * With "Ghi nhớ thiết bị này" ticked, the browser is remembered (lib/speaking/owner-device.ts) and can later renew the
 * same short permit without a new code; consent and Start still come before the mic.
 */
export async function POST(request: Request) {
  try {
    const body = await parseSpeakingRequest(request, stepUpRequest);
    const db = storage();
    const user = await getHubUser(db);
    const pilot = ownerPilot(env);
    // Every other profile, and every unconfigured deployment, gets the same answer.
    if (!user?.profileMode || !pilot || user.id !== pilot.profile || !await ownerEligible(db, pilot, env)) throw notFound();
    // Switching Speaking off only removes access, so it is never held back by the limiter.
    if (body.action === 'withdraw-audio-consent') {
      await withdrawAudioConsent(db, pilot);
      return Response.json({ audioFeedback: await audioFeedbackState(db, pilot) }, { headers });
    }
    if (body.action === 'withdraw-consent') {
      // Turning Speaking off turns the audio feedback off too: implied by its Speaking revision, and recorded while the
      // switch is on (so this path never needs migration 0064 while the feature is off).
      if (audioFeedbackOn(env, pilot)) await withdrawAudioConsent(db, pilot);
      await withdrawOwnerConsent(db, pilot);
      await endOpenOwnerCall(db, pilot.profile);
      return Response.json({ consent: await ownerConsentState(db, pilot) }, { headers });
    }
    const limiter = env.HOUSEHOLD_LIMITER;
    if (!limiter && !isLocal(request)) throw new ApiError(503, 'Cuộc gọi đang tạm tắt.');
    if (limiter && !(await limiter.limit({ key: 'speaking-owner:' + pilot.account })).success)
      throw new ApiError(429, 'Thử lại sau ít phút.');
    const secure = new URL(request.url).protocol === 'https:';
    if (body.action === 'send') {
      const sent = await sendOwnerCode(db, env, pilot, request);
      if (sent.status === 'held') throw new ApiError(429, 'Vừa gửi mã. Hãy đợi một phút rồi gửi lại.');
      if (sent.status === 'failed') {
        console.warn('Speaking owner code not delivered');
        throw new ApiError(503, 'Chưa gửi được mã. Thử lại sau ít phút.');
      }
      return Response.json({ sent: true, expiresInSeconds: OWNER_CODE_MS / 1000 }, { headers: { ...headers, 'Set-Cookie': sent.cookie } });
    }
    const cookies = request.headers.get('cookie');
    if (body.action === 'audio-consent') {
      if (!audioFeedbackOn(env, pilot)) throw notFound();
      const permit = await ownerPermitHash(db, cookies, env.PROFILE_COOKIE_SECRET, pilot, user.id);
      if (!permit) throw new ApiError(403, 'Hãy đăng nhập Bài Nói trên trình duyệt này trước khi bật.');
      if (!await grantAudioConsent(db, pilot, permit, body.hash))
        throw new ApiError(409, 'Bài Nói chưa bật, thông báo vừa thay đổi hoặc quyền trên máy này vừa hết. Hãy tải lại trang rồi đọc lại.');
      return Response.json({ audioFeedback: await audioFeedbackState(db, pilot) }, { headers });
    }
    if (body.action === 'consent') {
      const permit = await ownerPermitHash(db, cookies, env.PROFILE_COOKIE_SECRET, pilot, user.id);
      if (!permit) throw new ApiError(403, 'Hãy đăng nhập Bài Nói trên trình duyệt này trước khi bật.');
      if (!await grantOwnerConsent(db, pilot, permit, body.hash))
        throw new ApiError(409, 'Thông báo vừa thay đổi hoặc quyền trên máy này vừa hết. Hãy tải lại trang rồi đọc lại.');
      return Response.json({ consent: await ownerConsentState(db, pilot) }, { headers });
    }
    if (body.action === 'sign-out-everywhere') {
      // The family profile choice is not enough: this browser must hold its own permit (code or sign-in).
      if (!await ownerPermitHash(db, cookies, env.PROFILE_COOKIE_SECRET, pilot, user.id))
        throw new ApiError(403, 'Hãy xác minh trên trình duyệt này trước khi đăng xuất trên mọi máy.');
      await signOutOwnerEverywhere(db, pilot);
      await endOpenOwnerCall(db, pilot.profile);
      const reply = new Headers(headers);
      reply.append('Set-Cookie', clearOwnerStepUp(secure));
      reply.append('Set-Cookie', clearOwnerCode(secure));
      reply.append('Set-Cookie', clearOwnerDevice(secure));
      return Response.json({ steppedUp: false, remembered: false, enrolled: false }, { headers: reply });
    }
    if (body.action === 'resume') {
      const signIn = await householdSessionKey(request, env)
        ? await touchOwnerDevice(db, env.PROFILE_COOKIE_SECRET, pilot, cookies) : null;
      if (!signIn) {
        console.warn('Speaking owner device not remembered');
        const reply = new Headers(headers);
        if (readCookie(cookies, OWNER_DEVICE_COOKIE)) reply.append('Set-Cookie', clearOwnerDevice(secure));
        return Response.json({ error: 'Trình duyệt này chưa đăng nhập bài Nói. Hãy gửi mã tới email.' }, { status: 403, headers: reply });
      }
      const reply = new Headers(headers);
      reply.append('Set-Cookie', await issueOwnerStepUp(db, env.PROFILE_COOKIE_SECRET, pilot, secure, signInGuard(pilot, signIn)));
      // Same token, fresh lifetime: an active browser stays signed in without ever reaching the browser's cookie limit.
      const renewed = renewedDeviceCookie(cookies, secure);
      if (renewed) reply.append('Set-Cookie', renewed);
      return Response.json({ steppedUp: true, expiresInSeconds: OWNER_STEP_UP_MS / 1000, remembered: true, rememberedUntil: signIn.until },
        { headers: reply });
    }
    // The code is consumed only while the generation it was sent under is current (no sign-out or eligibility change since).
    const generation = await consumeOwnerCode(db, env, pilot, request, body.code);
    if (generation === null) {
      console.warn('Speaking owner code rejected');
      await new Promise(resolve => setTimeout(resolve, 300));
      throw new ApiError(403, 'Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.');
    }
    // One verified code enrolls the exact account, profile, notebook and project (kept if already enrolled).
    if (!await enrollOwner(db, pilot, generation)) throw new OwnerScopeChanged();
    const permit = await issueOwnerStepUp(db, env.PROFILE_COOKIE_SECRET, pilot, secure, enrollmentGuard(pilot, generation));
    const reply = new Headers(headers);
    reply.append('Set-Cookie', permit);
    reply.append('Set-Cookie', clearOwnerCode(secure));
    if (body.remember === true) {
      const signedIn = await rememberOwnerDevice(db, env.PROFILE_COOKIE_SECRET, pilot, cookies, secure, generation);
      if (!signedIn) throw new OwnerScopeChanged();
      reply.append('Set-Cookie', signedIn);
    } else if (readCookie(cookies, OWNER_DEVICE_COOKIE)) {
      // Verifying without the box means this browser should not stay remembered.
      await forgetOwnerDevice(db, cookies, env.PROFILE_COOKIE_SECRET);
      reply.append('Set-Cookie', clearOwnerDevice(secure));
    }
    return Response.json({ steppedUp: true, expiresInSeconds: OWNER_STEP_UP_MS / 1000, remembered: body.remember === true },
      { headers: reply });
  } catch (error) {
    if (error instanceof OwnerScopeChanged) {
      console.warn('Speaking owner scope changed during the request');
      return apiFailure(new ApiError(409, scopeChanged), 'Chưa xác minh được.', headers);
    }
    return apiFailure(error, 'Chưa xác minh được.', headers);
  }
}

/** Read-only: whether this browser has a code waiting and whether it is remembered. Same 404 for everyone but the owner. */
export async function GET(request: Request) {
  try {
    const db = storage();
    const user = await getHubUser(db);
    const pilot = ownerPilot(env);
    if (!user?.profileMode || !pilot || user.id !== pilot.profile || !await ownerEligible(db, pilot, env)) throw notFound();
    const cookies = request.headers.get('cookie');
    const until = await ownerDeviceUntil(db, env.PROFILE_COOKIE_SECRET, pilot, user.id, cookies);
    return Response.json({ codePending: await ownerCodePending(db, env, pilot, request), remembered: !!until, rememberedUntil: until,
      enrolled: await ownerEnrollment(db, pilot) !== null,
      steppedUp: !!await ownerPermitHash(db, cookies, env.PROFILE_COOKIE_SECRET, pilot, user.id),
      recipient: await ownerRecipientHint(db, pilot), consent: await ownerConsentState(db, pilot),
      audioFeedback: await audioFeedbackState(db, pilot),
      notebook: (await db.prepare('SELECT title FROM subjects WHERE id=? AND learner_id=?').bind(pilot.subject, pilot.profile).first<{ title: string }>())?.title ?? null,
    }, { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa đọc được.', headers);
  }
}

/** Ends the step-up early and forgets this browser ("Quên thiết bị"). Always allowed; it can only remove access. */
export async function DELETE(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin)
    return Response.json({ error: 'Nguồn yêu cầu không hợp lệ.' }, { status: 403, headers });
  try {
    await revokeBrowserSpeaking(storage(),request);
    const secure = new URL(request.url).protocol === 'https:';
    const reply = new Headers(headers);
    reply.append('Set-Cookie', clearOwnerStepUp(secure));
    reply.append('Set-Cookie', clearOwnerCode(secure));
    reply.append('Set-Cookie', clearOwnerDevice(secure));
    return Response.json({ steppedUp: false, remembered: false }, { headers: reply });
  } catch (error) {
    return apiFailure(error,'Chưa khóa được quyền mở cuộc gọi.',headers);
  }
}
