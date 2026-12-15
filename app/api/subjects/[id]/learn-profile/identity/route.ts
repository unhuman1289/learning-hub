import { env } from 'cloudflare:workers';
import { storage } from '../../../../../../db/storage';
import { getHubUser } from '../../../../../../lib/auth/session';
import { apiFailure, ApiError } from '../../../../../../lib/api-error';
import { confirmOwnerEmail } from '../../../../../../lib/subjects/learn-profile-choice';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control':'private, no-store' };

export async function POST(req: Request, context: {params:Promise<{id:string}>}) {
  try {
    const url=new URL(req.url);
    if (url.search || req.headers.get('origin')!==url.origin ||
        req.headers.get('content-type')?.split(';')[0]!=='application/json')
      throw new ApiError(403,'Yêu cầu không hợp lệ.');
    const db=storage(), user=await getHubUser(db,req.headers);
    const {id}=await context.params;
    if (!user || req.headers.get('X-LH-Profile')!==user.id || !/^sub_[0-9a-f]{20}$/.test(id))
      throw new ApiError(404,'Không tìm thấy Hồ sơ học.');
    const body=await req.json() as {send?:unknown;code?:unknown} | null;
    if (!body || Object.keys(body).length!==1 ||
      (body.send!==true && !(typeof body.code==='string' && /^\d{6}$/.test(body.code))))
      throw new ApiError(400,'Kiểm tra lại yêu cầu xác minh.');
    const cookie=await confirmOwnerEmail(db,env,req,user,id,body.send===true ? {send:true} : {code:String(body.code)});
    return Response.json({verified:body.send!==true},{headers:{...headers,'Set-Cookie':cookie}});
  } catch (error) {
    return apiFailure(error,'Chưa xác nhận được danh tính.',headers);
  }
}
