import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { requireExpectedViewer } from '../../../../../lib/access';
import { apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';
import { setWeeklyAiConsent, setWeeklyAiDesignation, weeklyAiPilotNotebook, weeklyAiReferencesEnabled } from '../../../../../lib/knowledge/weekly-ai-references';

const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^sub_[0-9a-f]{20}$/.test(id) || new URL(req.url).searchParams.has('learner'))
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
  const action = command && typeof command === 'object' && 'action' in command ? command.action : undefined;
  if (!command || typeof command !== 'object' || !('enabled' in command) || typeof command.enabled !== 'boolean'
    || (action !== undefined && action !== 'designate' && action !== 'consent')
    || !('version' in command) || typeof command.version !== 'number' || !Number.isSafeInteger(command.version) || command.version < 0)
    return Response.json({ error: 'Lựa chọn không hợp lệ.' }, { status: 400, headers });
  const scope = weeklyAiPilotNotebook(env);
  // Rights-reducing operations remain available to the exact owner after a cohort
  // switch or a pause; they never add a consent or designation.
  if (command.enabled && (!weeklyAiReferencesEnabled(env) || (scope !== null && scope !== id)))
    return Response.json({ error: 'Không tìm thấy sổ.' }, { status: 404, headers });
  try {
    const management = Boolean(user.profileMode && user.role !== 'learner');
    if (action === 'designate') {
      if (management && command.enabled)
        return Response.json({ error: 'Hãy mở sổ trong hồ sơ đang học.' }, { status: 403, headers });
      await setWeeklyAiDesignation(db, user.id, id, command.enabled, command.version, scope);
    } else await setWeeklyAiConsent(db, user.id, id, command.enabled, command.version, new Date(), { canonicalOnly: management, scope });
    return Response.json({ saved: true }, { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa lưu được lựa chọn.', headers);
  }
}
