import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { requireExpectedViewer } from '../../../../../lib/access';
import { apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';
import { setWeeklyAiConsent, weeklyAiReferencesEnabled } from '../../../../../lib/knowledge/weekly-ai-references';

const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!weeklyAiReferencesEnabled(env) || !/^sub_[0-9a-f]{20}$/.test(id) || new URL(req.url).searchParams.has('learner'))
    return Response.json({ error: 'Không tìm thấy sổ.' }, { status: 404, headers });
  if (req.headers.get('origin') !== new URL(req.url).origin)
    return Response.json({ error: 'Yêu cầu đổi lựa chọn không hợp lệ.' }, { status: 403, headers });
  const db = storage();
  const user = await getHubUser(db);
  if (!user) return Response.json({ error: 'Cần đăng nhập.' }, { status: 401, headers });
  const expectedViewer = requireExpectedViewer(req, user);
  if (expectedViewer) return expectedViewer;
  if (req.headers.get('X-LH-Profile') === null)
    return Response.json({ error: 'Cần xác nhận hồ sơ đang dùng.' }, { status: 403, headers });
  const command = await req.json().catch(() => null);
  if (!command || typeof command !== 'object' || !('enabled' in command) || typeof command.enabled !== 'boolean'
    || !('version' in command) || typeof command.version !== 'number' || !Number.isSafeInteger(command.version) || command.version < 0)
    return Response.json({ error: 'Lựa chọn không hợp lệ.' }, { status: 400, headers });
  try {
    await setWeeklyAiConsent(db, user.id, id, command.enabled, command.version);
    return Response.json({ saved: true }, { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa lưu được lựa chọn.', headers);
  }
}
