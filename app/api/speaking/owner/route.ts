import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { parseSpeakingRequest, revokeBrowserSpeaking } from '../../../../lib/speaking/http';
import { clearOwnerStepUp, issueOwnerStepUp, OWNER_STEP_UP_MS, ownerEligible, ownerPilot } from '../../../../lib/speaking/owner';
import { clearOwnerCode, OWNER_CODE_MS, ownerCodePending, sendOwnerCode, verifyOwnerCode } from '../../../../lib/speaking/owner-code';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => new ApiError(404, 'Không tìm thấy.');
const isLocal = (request: Request) => env.APP_ENV === 'local' && env.ENVIRONMENT === 'local'
  && ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);

const stepUpRequest = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('send') }),
  z.strictObject({ action: z.literal('verify'), code: z.string().regex(/^\d{6}$/) }),
]);

/**
 * Owner-only step-up for the Speaking pilot: e-mail a one-time code to the configured account's verified address,
 * then exchange it on this browser for the 15-minute permit. The response never contains the code or the address.
 */
export async function POST(request: Request) {
  try {
    const body = await parseSpeakingRequest(request, stepUpRequest);
    const db = storage();
    const user = await getHubUser(db);
    const pilot = ownerPilot(env);
    // Every other profile, and every unconfigured deployment, gets the same answer.
    if (!user?.profileMode || !pilot || user.id !== pilot.profile || !await ownerEligible(db, pilot, env)) throw notFound();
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
    if (await verifyOwnerCode(db, env, pilot, request, body.code) !== 'verified') {
      console.warn('Speaking owner code rejected');
      await new Promise(resolve => setTimeout(resolve, 300));
      throw new ApiError(403, 'Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.');
    }
    const permit = await issueOwnerStepUp(db, env.PROFILE_COOKIE_SECRET, pilot, secure);
    const reply = new Headers(headers);
    reply.append('Set-Cookie', permit);
    reply.append('Set-Cookie', clearOwnerCode(secure));
    return Response.json({ steppedUp: true, expiresInSeconds: OWNER_STEP_UP_MS / 1000 }, { headers: reply });
  } catch (error) {
    return apiFailure(error, 'Chưa xác minh được.', headers);
  }
}

/** Read-only: whether this browser has a code waiting to be entered. Same 404 for everyone but the owner. */
export async function GET(request: Request) {
  try {
    const db = storage();
    const user = await getHubUser(db);
    const pilot = ownerPilot(env);
    if (!user?.profileMode || !pilot || user.id !== pilot.profile || !await ownerEligible(db, pilot, env)) throw notFound();
    return Response.json({ codePending: await ownerCodePending(db, env, pilot, request) }, { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa đọc được.', headers);
  }
}

/** Ends the step-up early. Always allowed; it can only remove access. */
export async function DELETE(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin)
    return Response.json({ error: 'Nguồn yêu cầu không hợp lệ.' }, { status: 403, headers });
  try {
    await revokeBrowserSpeaking(storage(),request);
    const secure = new URL(request.url).protocol === 'https:';
    const reply = new Headers(headers);
    reply.append('Set-Cookie', clearOwnerStepUp(secure));
    reply.append('Set-Cookie', clearOwnerCode(secure));
    return Response.json({ steppedUp: false }, { headers: reply });
  } catch (error) {
    return apiFailure(error,'Chưa khóa được quyền mở cuộc gọi.',headers);
  }
}
