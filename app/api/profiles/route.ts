import { env } from 'cloudflare:workers';
import { clearLearnIdentity } from '../../../lib/auth/learn-profile-email';
import { storage } from '../../../db/storage';
import { apiFailure, ApiError } from '../../../lib/api-error';
import {
  MANAGE_COOKIE,
  MANAGE_HOURS,
  PROFILE_COOKIE,
  cookie,
  householdMode,
  manageActive,
  profileFromCookie,
  signValue,
} from '../../../lib/household';
import { changeDeclarationContext } from '../../../lib/speaking/self-declaration-context';
import { revokeBrowserSpeaking } from '../../../lib/speaking/http';
import { clearOwnerStepUp } from '../../../lib/speaking/owner';
import { clearLegacyOwnerCode, clearOwnerCode } from '../../../lib/speaking/owner-code';
import { clearOwnerDevice } from '../../../lib/speaking/owner-device';
import { activeProfile, archiveProfile, checkManagePin, createProfile, listProfiles, setManagePin, updateProfileAvatar } from '../../../lib/profiles';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

/** Family profiles (docs/plan/LOCAL-GRADER.md L5). Exists only behind the household gate. */
export async function GET(req: Request) {
  if (!householdMode(env)) return Response.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const cookies = req.headers.get('cookie');
    return Response.json(
      {
        profiles: await listProfiles(storage(), env.HOUSEHOLD_LEGACY_PROFILE_IDS),
        current: await profileFromCookie(cookies, env.PROFILE_COOKIE_SECRET),
        manage: await manageActive(cookies, env.PROFILE_COOKIE_SECRET),
      },
      { headers },
    );
  } catch (e) {
    return apiFailure(e, 'Không đọc được danh sách hồ sơ.', headers);
  }
}

export async function POST(req: Request) {
  if (!householdMode(env)) return Response.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const origin = env.APP_ORIGIN || new URL(req.url).origin;
    if (req.headers.get('Origin') !== origin || !req.headers.get('Content-Type')?.startsWith('application/json'))
      throw new ApiError(403, 'Yêu cầu phải đến từ Learning Hub.');
    const db = storage(),
      cookies = req.headers.get('cookie'),
      secure = new URL(req.url).protocol === 'https:',
      body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.action !== 'string') throw new ApiError(400, 'Yêu cầu không hợp lệ.');
    const manage = await manageActive(cookies, env.PROFILE_COOKIE_SECRET);
    const localLoopback = env.APP_ENV === 'local' && env.ENVIRONMENT === 'local'
      && ['127.0.0.1', 'localhost'].includes(new URL(req.url).hostname);
    let clearIdentity: string | null = null;
    const formCookie = async (target: string | null) => {
      clearIdentity = await clearLearnIdentity(db,env,req);
      return changeDeclarationContext(db, cookies, env.PROFILE_COOKIE_SECRET, target, secure || !localLoopback);
    };
    const reply = (value: unknown, ...setCookies: string[]) => {
      const h = new Headers(headers);
      if (clearIdentity) h.append('Set-Cookie',clearIdentity);
      for (const c of setCookies) h.append('Set-Cookie', c);
      return Response.json(value, { headers: h });
    };
    switch (body.action) {
      case 'select': {
        const id = await activeProfile(db, body.id, env.HOUSEHOLD_LEGACY_PROFILE_IDS);
        await revokeBrowserSpeaking(db,req);
        // Switching person always leaves manage mode.
        return reply(
          { current: id },
          cookie(PROFILE_COOKIE, await signValue(env.PROFILE_COOKIE_SECRET, id), 365 * 86400, secure),
          cookie(MANAGE_COOKIE, '', 0, secure),
          await formCookie(id),
          clearOwnerStepUp(secure), clearOwnerCode(secure), clearLegacyOwnerCode(secure), clearOwnerDevice(secure),
        );
      }
      case 'leave':
        await revokeBrowserSpeaking(db,req);
        return reply({ current: null }, cookie(PROFILE_COOKIE, '', 0, secure),
          cookie(MANAGE_COOKIE, '', 0, secure), await formCookie(null), clearOwnerStepUp(secure), clearOwnerCode(secure), clearLegacyOwnerCode(secure), clearOwnerDevice(secure));
      case 'manage': {
        if (!(await checkManagePin(db, body.pin))) throw new ApiError(403, 'PIN chưa đúng.');
        await revokeBrowserSpeaking(db,req);
        const until = String(Math.floor(Date.now() / 1000) + MANAGE_HOURS * 3600);
        return reply({ manage: true }, cookie(MANAGE_COOKIE, await signValue(env.PROFILE_COOKIE_SECRET, until), MANAGE_HOURS * 3600, secure), await formCookie(null), clearOwnerStepUp(secure), clearOwnerCode(secure), clearLegacyOwnerCode(secure), clearOwnerDevice(secure));
      }
      case 'unmanage': {
        await revokeBrowserSpeaking(db,req);
        const current = await profileFromCookie(cookies, env.PROFILE_COOKIE_SECRET);
        return reply({ manage: false }, cookie(MANAGE_COOKIE, '', 0, secure), await formCookie(current), clearOwnerStepUp(secure), clearOwnerCode(secure), clearLegacyOwnerCode(secure), clearOwnerDevice(secure));
      }
      case 'create':
        if (!manage) throw new ApiError(403, 'Bật chế độ quản lý để thêm hồ sơ.');
        return reply({ profile: await createProfile(db, body) });
      case 'avatar': {
        const current = await profileFromCookie(cookies, env.PROFILE_COOKIE_SECRET);
        if (!manage && (!current || body.id !== undefined))
          throw new ApiError(403, 'Chỉ có thể đổi emoji của hồ sơ đang dùng.');
        const id = body.id ?? current;
        return reply({ avatar: await updateProfileAvatar(db, id, body.avatar, env.HOUSEHOLD_LEGACY_PROFILE_IDS) });
      }
      case 'archive':
        if (!manage) throw new ApiError(403, 'Bật chế độ quản lý để ẩn hồ sơ.');
        await archiveProfile(db, body.id);
        return reply({ archived: true });
      case 'pin':
        if (!manage) throw new ApiError(403, 'Bật chế độ quản lý để đặt PIN.');
        await setManagePin(db, body.pin ?? null);
        return reply({ pin: body.pin ? 'set' : 'cleared' });
      default:
        throw new ApiError(400, 'Yêu cầu không hợp lệ.');
    }
  } catch (e) {
    return apiFailure(e, 'Chưa lưu được thay đổi hồ sơ.', headers);
  }
}
