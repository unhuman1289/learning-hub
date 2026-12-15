import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { requireExpectedViewer } from '../../../../../lib/access';
import { apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';
import { saveTransferPilotStatus, transferPilotPin } from '../../../../../lib/ai-jobs/transfer-consent';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function PATCH(req: Request, context: {params: Promise<{id:string}>}) {
  const db = storage();
  const user = await getHubUser(db);
  if (!user) return Response.json({error:'Cần đăng nhập.'},{status:401,headers});
  const mismatch = requireExpectedViewer(req,user);
  if (mismatch) return mismatch;
  if (req.headers.get('origin') !== new URL(req.url).origin)
    return Response.json({error:'Yêu cầu ngoài trang.'},{status:403,headers});
  const {id} = await context.params;
  const pin = transferPilotPin(env,user.id,id);
  if (!pin || user.role !== 'learner' || new URL(req.url).searchParams.has('learner'))
    return Response.json({error:'Không tìm thấy sổ.'},{status:404,headers});
  try {
    const body = await req.json().catch(()=>null) as Record<string,unknown> | null;
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 2 ||
        typeof body.enabled !== 'boolean' || typeof body.revision !== 'string' ||
        !/^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(body.revision))
      return Response.json({error:'Cài đặt không hợp lệ.'},{status:400,headers});
    return Response.json(await saveTransferPilotStatus(db,pin,body.revision,body.enabled),
      {headers:{...headers,'X-LH-Profile':user.id}});
  } catch (error) {
    return apiFailure(error,'Chưa lưu được tùy chọn ôn lại.',headers);
  }
}
