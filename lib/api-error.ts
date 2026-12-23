export class ApiError extends Error {
  status:number;
  readonly code?:string;
  constructor(status:number,message:string,code?:string){super(message);this.status=status;this.code=code;this.name='ApiError';}
}
export function apiFailure(error:unknown,fallback:string,headers:HeadersInit={}){
  if(error instanceof ApiError){
    const responseHeaders=new Headers(headers);
    if(error.status===429&&!responseHeaders.has('Retry-After'))responseHeaders.set('Retry-After','60');
    return Response.json({error:error.message,...(error.code?{code:error.code}:{})},{status:error.status,headers:responseHeaders});
  }
  if(error instanceof Error && /\baudio_retirement_(inflight|expired)\b/.test(error.message)){
    const inFlight=/\baudio_retirement_inflight\b/.test(error.message);
    return Response.json({error:inFlight?'Bài đã nộp đang xử lý lưu trữ âm thanh. Lịch sử vẫn xem được.':
      'Bài đã hết thời hạn lưu âm thanh; không thể mở lại để làm bài.',code:inFlight?'audio_retirement_inflight':'audio_retirement_expired'},
      {status:409,headers});
  }
  if(error instanceof SyntaxError)return Response.json({error:'JSON không hợp lệ.'},{status:400,headers});
  console.error(fallback,error);
  return Response.json({error:fallback},{status:503,headers});
}
