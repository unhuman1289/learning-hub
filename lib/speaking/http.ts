import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { ApiError } from '../api-error';
import { privateHeaders } from '../lesson-v2/route-helpers';
import { readBoundedText } from '../mcp/body';

export async function parseSpeakingRequest<T>(request:Request,schema:z.ZodType<T>) {
  if (request.headers.get('origin')!==new URL(request.url).origin) throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
  const text=await readBoundedText(request,20_480);
  if (text===null) throw new ApiError(413,'Gói kết nối quá lớn.');
  let value:unknown;
  try { value=JSON.parse(text); }
  catch { throw new ApiError(400,'Dữ liệu cuộc gọi chưa hợp lệ.'); }
  const parsed=schema.safeParse(value);
  if (!parsed.success) throw new ApiError(400,'Dữ liệu cuộc gọi chưa hợp lệ.');
  return parsed.data;
}

export async function speakRoom(learner:string,id:string,action:string,extra?:{generation?:number;offer?:string;fromMs?:number;toMs?:number;playback?:{generation:number;fromMs:number;toMs:number}[]}) {
  const binding=env.SPEAKING_ROOM;
  if (!binding) throw new ApiError(503,'Cuộc gọi đang tạm tắt.');
  const room=binding.get(binding.idFromName(id));
  const response=await room.fetch('https://speaking-room.internal/control',{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({learner,id,action,...extra}),
  });
  return new Response(response.body,{status:response.status,headers:{
    ...privateHeaders,...(response.status!==204 && {'Content-Type':'application/json'}),
  }});
}
