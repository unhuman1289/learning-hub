import { env } from 'cloudflare:workers';
import { storage } from '../../../../db/storage';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { getHubUser } from '../../../../lib/auth/session';
import { householdMode, manageActive } from '../../../../lib/household';
import { getDeclarationContext } from '../../../../lib/speaking/self-declaration-context';
import { DECLARATION_SUBJECT_HEADER, declarationSubject, type DeclarationAction } from '../../../../lib/speaking/self-declaration-protocol';
import { readDeclaration, saveDeclaration } from '../../../../lib/speaking/self-declaration';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const conflict = () => new ApiError(409, 'Hồ sơ hoặc lời xác nhận đã thay đổi. Đóng rồi mở lại Cài đặt để kiểm tra, sau đó tự bấm lại nếu muốn.');

async function scopeFor(req: Request) {
  if (!householdMode(env)) throw new ApiError(404, 'Không tìm thấy.');
  if (new URL(req.url).search) throw new ApiError(400, 'Yêu cầu không hợp lệ.');
  const db = storage();
  const user = await getHubUser(db, req.headers);
  const cookies = req.headers.get('cookie');
  const secret = env.PROFILE_COOKIE_SECRET;
  if (!user?.profileMode || await manageActive(cookies, secret))
    throw new ApiError(403, 'Chỉ hồ sơ đang dùng ngoài chế độ quản lý mới có thể làm việc này.');
  if (req.headers.get(DECLARATION_SUBJECT_HEADER) !== await declarationSubject(user.id)) throw conflict();
  return {
    db, profile: user.id, secret,
    legacyVisible: (env.HOUSEHOLD_LEGACY_PROFILE_IDS ?? '').split(',').some(id => id.trim() === user.id),
    context: await getDeclarationContext(db, cookies, secret, user.id, Date.now()),
  };
}

async function bodyFor(req: Request): Promise<{ action: DeclarationAction; token: string }> {
  if (req.headers.get('origin') !== (env.APP_ORIGIN || new URL(req.url).origin)
    || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') ?? '')
    || (req.headers.has('sec-fetch-site') && req.headers.get('sec-fetch-site') !== 'same-origin'))
    throw new ApiError(403, 'Yêu cầu phải đến từ Learning Hub.');
  const reader = req.body?.getReader();
  if (!reader) throw new ApiError(400, 'Yêu cầu không hợp lệ.');
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for (;;) {
    const input = await reader.read();
    if (input.done) break;
    size += input.value.byteLength;
    if (size > 1024) { await reader.cancel(); throw new ApiError(413, 'Yêu cầu quá lớn.'); }
    text += decoder.decode(input.value, { stream: true });
  }
  let body: Record<string, unknown> | null;
  try { body = JSON.parse(text + decoder.decode()); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2
    || (body.action !== 'declare' && body.action !== 'withdraw') || typeof body.token !== 'string')
    throw new ApiError(400, 'Yêu cầu không hợp lệ.');
  return { action: body.action, token: body.token };
}

export async function GET(req: Request) {
  try {
    const scope = await scopeFor(req);
    const state = await readDeclaration(scope.db, scope);
    return Response.json(state, { headers });
  } catch (e) { return apiFailure(e, 'Chưa đọc được lời xác nhận.', headers); }
}
export async function POST(req: Request) {
  try {
    const { action, token } = await bodyFor(req);
    const scope = await scopeFor(req);
    if (!await saveDeclaration(scope.db, scope, action, token)) throw conflict();
    const status = await readDeclaration(scope.db, scope);
    return Response.json({ saved: true, status }, { headers });
  } catch (e) { return apiFailure(e, 'Chưa lưu được lời xác nhận.', headers); }
}
