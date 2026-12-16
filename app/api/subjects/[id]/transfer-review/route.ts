import { env } from 'cloudflare:workers';
import { storage } from '../../../../../db/storage';
import { requireExpectedViewer } from '../../../../../lib/access';
import { apiFailure } from '../../../../../lib/api-error';
import { readBoundedText } from '../../../../../lib/mcp/body';
import { getHubUser } from '../../../../../lib/auth/session';
import { saveTransferPilotStatus, transferPersonalActor, transferPilotPin } from '../../../../../lib/ai-jobs/transfer-consent';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };

export async function PATCH(req: Request, context: {params: Promise<{id:string}>}) {
  try {
    // Consume this small PATCH body before any early rejection so the next request can reuse the connection.
    const text = await readBoundedText(req,512);
    if (text === null) return Response.json({error:'Dữ liệu quá dài.'},{status:413,headers});
    const db = storage();
    const user = await getHubUser(db);
    if (!user) return Response.json({error:'Cần đăng nhập.'},{status:401,headers});
    const mismatch = requireExpectedViewer(req,user);
    if (mismatch) return mismatch;
    if (req.headers.get('X-LH-Profile')!==user.id)
      return Response.json({error:'Cần xác nhận hồ sơ đang dùng.'},{status:403,headers});
    if (req.headers.get('origin') !== new URL(req.url).origin)
      return Response.json({error:'Yêu cầu ngoài trang.'},{status:403,headers});
    const {id} = await context.params;
    const pin = transferPilotPin(env,user.id,id);
    if (!pin || user.role !== 'learner' || new URL(req.url).searchParams.has('learner'))
      return Response.json({error:'Không tìm thấy sổ.'},{status:404,headers});
    let body: Record<string,unknown> | null = null;
    try { body = JSON.parse(text); } catch { /* Invalid JSON uses the same validation error. */ }
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 2 ||
        typeof body.enabled !== 'boolean' || typeof body.revision !== 'string' ||
        !/^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(body.revision))
      return Response.json({error:'Cài đặt không hợp lệ.'},{status:400,headers});
    const actor = await transferPersonalActor(db,env,user.id,req,user.profileMode);
    if (!actor) return Response.json({error:'Cần xác minh danh tính cá nhân để đổi tùy chọn ôn lại.'},{status:403,headers});
    return Response.json(await saveTransferPilotStatus(db,pin,body.revision,body.enabled,actor),
      {headers:{...headers,'X-LH-Profile':user.id}});
  } catch (error) {
    return apiFailure(error,'Chưa lưu được tùy chọn ôn lại.',headers);
  }
}
