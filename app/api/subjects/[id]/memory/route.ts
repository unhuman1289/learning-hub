import { env } from 'cloudflare:workers';
import { sameAccountPersonalGuard } from '../../../../../lib/auth/same-account-personal';
import { storage } from '../../../../../db/storage';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{id:string}> };
const headers = { 'Cache-Control':'private, no-store' };
const missing = () => new ApiError(404,'Không tìm thấy Hồ sơ học.');
const activeOwner = "EXISTS (SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active')";
type Memory = { body:string; revision:number };

async function respond(req:Request, context:Context) {
  try {
    const db = storage();
    const user = await getHubUser(db,req.headers);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const {id} = await context.params;
    const url = new URL(req.url);
    if (!/^sub_[0-9a-f]{20}$/.test(id) || url.searchParams.has('learner') ||
      req.headers.get('X-LH-Profile') !== user.id ||
      (user.role !== 'learner' && (user.role !== 'admin' || user.profileMode))) throw missing();
    const owned = `s.id=? AND s.learner_id=? AND s.status<>'archived' AND ${activeOwner}`;
    const params = [id,user.id];
    const personal = user.profileMode ? await sameAccountPersonalGuard(db,env,req,user.id) : null;
    const needsSignIn = () => new ApiError(403,'Hãy xác minh trên thiết bị này trong Hồ sơ → Cài đặt cá nhân → Bài Nói, rồi mở lại Hồ sơ học. Không cần bật Bài Nói. Nếu hồ sơ chưa có mục xác minh này, hiện chưa mở được ghi chú.', 'memory_personal_sign_in');
    const deny = async (): Promise<never> => {
      if (!await db.prepare(`SELECT 1 FROM subjects s WHERE ${owned}`).bind(...params).first()) throw missing();
      throw needsSignIn();
    };
    if (user.profileMode && !personal) await deny();
    const scope = personal ? `${owned} AND ${personal.sql}` : owned;
    const bound = [...params,...(personal?.params ?? [])];
    const confirmed = { ...headers, 'X-LH-Profile': user.id };
    if (req.method === 'GET') {
      const row = await db.prepare(`SELECT coalesce(m.body,'') body,coalesce(m.revision,0) revision
        FROM subjects s LEFT JOIN notebook_memory m ON m.subject_id=s.id AND m.owner_id=s.learner_id WHERE ${scope}`)
        .bind(...bound).first<Memory>();
      if (!row) return await deny();
      return Response.json(row,{headers:confirmed});
    }
    if (req.headers.get('Origin') !== url.origin) throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
    const limit = 26000;
    if (Number(req.headers.get('Content-Length')) > limit) throw new ApiError(413,'Ghi chú quá dài.');
    const serialized = await req.text();
    if (serialized.length > limit) throw new ApiError(413,'Ghi chú quá dài.');
    let body;
    try { body = JSON.parse(serialized); } catch { throw new ApiError(400,'Ghi chú không hợp lệ.'); }
    if (typeof body?.body !== 'string' || body.body.length > 4000 ||
      !Number.isSafeInteger(body.revision) || body.revision < 0 || body.revision >= Number.MAX_SAFE_INTEGER)
      throw new ApiError(400,'Ghi chú không hợp lệ.');
    // Keep an empty row after clearing so stale forms cannot recreate the old text.
    const written = await db.prepare(`INSERT INTO notebook_memory(subject_id,owner_id,body,revision)
      SELECT s.id,s.learner_id,?,1 FROM subjects s WHERE ${scope}
        AND ?=coalesce((SELECT m.revision FROM notebook_memory m WHERE m.subject_id=s.id AND m.owner_id=s.learner_id),0)
      ON CONFLICT(subject_id) DO UPDATE SET body=excluded.body,revision=notebook_memory.revision+1
      WHERE notebook_memory.owner_id=excluded.owner_id AND notebook_memory.revision=?
      RETURNING body,revision`).bind(body.body,...bound,body.revision,body.revision).first<Memory>();
    if (!written) {
      if (!await db.prepare(`SELECT 1 FROM subjects s WHERE ${scope}`).bind(...bound).first()) return await deny();
      throw new ApiError(409,'Hồ sơ học vừa đổi ở nơi khác. Bản đang gõ vẫn còn.', 'memory_stale');
    }
    return Response.json(written,{headers:confirmed});
  } catch (error) {
    if (error instanceof ApiError) return apiFailure(error,'Chưa mở hoặc lưu được Hồ sơ học.',headers);
    // Do not write Memory content or bound database values into logging.
    return Response.json({error:'Chưa mở hoặc lưu được Hồ sơ học.'},{status:503,headers});
  }
}

export { respond as GET, respond as PATCH };
