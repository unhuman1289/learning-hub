import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { parseSpeakingRequest, revokeBrowserSpeaking } from '../../../../lib/speaking/http';
import { clearOwnerStepUp, issueOwnerStepUp, OWNER_STEP_UP_MS, ownerEligible, ownerPilot, verifyOwnerPassword } from '../../../../lib/speaking/owner';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => new ApiError(404, 'Không tìm thấy.');
const isLocal = (request: Request) => env.APP_ENV === 'local' && env.ENVIRONMENT === 'local'
  && ['localhost', '127.0.0.1'].includes(new URL(request.url).hostname);

/** Owner-only step-up for the Speaking pilot: re-enter the existing Hub account password on this browser. */
export async function POST(request: Request) {
  try {
    const { password } = await parseSpeakingRequest(request, z.strictObject({ password: z.string().min(1).max(128) }));
    const db = storage();
    const user = await getHubUser(db);
    const pilot = ownerPilot(env);
    // Every other profile, and every unconfigured deployment, gets the same answer.
    if (!user?.profileMode || !pilot || user.id !== pilot.profile || !await ownerEligible(db, pilot, env)) throw notFound();
    const limiter = env.HOUSEHOLD_LIMITER;
    if (!limiter && !isLocal(request)) throw new ApiError(503, 'Cuộc gọi đang tạm tắt.');
    if (limiter && !(await limiter.limit({ key: 'speaking-owner:' + pilot.account })).success)
      throw new ApiError(429, 'Thử lại sau ít phút.');
    if (!await verifyOwnerPassword(db, pilot, password)) {
      console.warn('Speaking owner step-up rejected');
      await new Promise(resolve => setTimeout(resolve, 800));
      throw new ApiError(403, 'Mật khẩu chưa đúng.');
    }
    const cookie = await issueOwnerStepUp(db,env.PROFILE_COOKIE_SECRET, pilot, new URL(request.url).protocol === 'https:');
    return Response.json({ steppedUp: true, expiresInSeconds: OWNER_STEP_UP_MS / 1000 },
      { headers: { ...headers, 'Set-Cookie': cookie } });
  } catch (error) {
    return apiFailure(error, 'Chưa xác minh được.', headers);
  }
}

/** Ends the step-up on this browser early. Always allowed; it can only remove access. */
export async function DELETE(request: Request) {
  if (request.headers.get('origin') !== new URL(request.url).origin)
    return Response.json({ error: 'Nguồn yêu cầu không hợp lệ.' }, { status: 403, headers });
  try {
    await revokeBrowserSpeaking(storage(),request.headers.get('cookie'));
    return Response.json({ steppedUp: false },
      { headers: { ...headers, 'Set-Cookie': clearOwnerStepUp(new URL(request.url).protocol === 'https:') } });
  } catch (error) {
    return apiFailure(error,'Chưa khóa được quyền mở cuộc gọi.',headers);
  }
}
