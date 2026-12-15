import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { requireExpectedViewer, resolveLearner } from '../../../../../lib/access';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';
import { ownerScope } from '../../../../../lib/subjects/learn-profile-choice';
import { learnProfilePin } from '../../../../../lib/subjects/learn-profile-scope';
import { readLearnProfile, reviewLearnProfile, saveLearnProfile } from '../../../../../lib/subjects/learn-profile';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };

async function respond(req: Request, context: Context) {
  const db = storage();
  const user = await getHubUser(db,req.headers);
  if (!user) return Response.json({ error: 'Cần đăng nhập.' }, { status: 401, headers });
  const mismatch = requireExpectedViewer(req, user);
  if (mismatch) return mismatch;
  const writes = req.method !== 'GET';
  if (writes && req.headers.get('origin') !== new URL(req.url).origin)
    return Response.json({ error: 'Origin rejected' }, { status: 403, headers });
  try {
    const { id } = await context.params;
    if (!/^sub_[0-9a-f]{20}$/.test(id)) throw new ApiError(404, 'Không tìm thấy sổ.');
    const learner = await resolveLearner(db, user, req, writes ? 'edit_goals' : 'read_work');
    if (learner instanceof Response) return learner;
    const scope = await ownerScope(db,env,req,user,learner,id);
    const pin = scope && learnProfilePin(scope);
    if (!scope || pin?.subjectId !== id || pin.learnerId !== learner || user.id !== learner ||
        req.headers.get('X-LH-Profile') !== learner)
      throw new ApiError(404, 'Không tìm thấy Hồ sơ học.');
    const scopedHeaders = { ...headers, 'X-LH-Profile': user.id };
    if (!writes) return Response.json(await readLearnProfile(db, scope, learner, id), { headers: scopedHeaders });
    const body = await req.json() as {
      revision?: unknown; epoch?: unknown; formKey?: unknown; optedIn?: unknown; weekly?: unknown; authorAllowed?: unknown;
    } | null;
    const expectedRevision = body?.revision;
    if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new ApiError(400, 'Phiên bản giáo án không hợp lệ.');
    const epoch = typeof body?.epoch === 'string' ? body.epoch : '';
    const formKey = typeof body?.formKey === 'string' ? body.formKey : '';
    if (req.method === 'PATCH') {
      if (typeof body?.optedIn !== 'boolean' || typeof body.weekly !== 'boolean' ||
          (body.authorAllowed !== undefined && typeof body.authorAllowed !== 'boolean'))
        throw new ApiError(400, 'Thiết lập rà soát không hợp lệ.');
      return Response.json(await saveLearnProfile(db, scope, learner, id,
        { revision: expectedRevision, epoch, formKey, optedIn: body.optedIn, weekly: body.weekly, authorAllowed: body.authorAllowed }),
      { headers: scopedHeaders });
    }
    return Response.json(await reviewLearnProfile(db, scope, learner, id,
      { expectedRevision, expectedEpoch: epoch, expectedFormKey: formKey }),
      { headers: scopedHeaders });
  } catch (error) {
    return apiFailure(error, 'Chưa xác nhận được giáo án.', headers);
  }
}

export { respond as GET, respond as POST, respond as PATCH };
