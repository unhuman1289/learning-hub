"use client";

import { useState } from "react";
import { buttonClass } from "./ui";
import { useSpeakingCall } from "./use-speaking-call";
import "./speaking-practice.css";

const clockLabel=(seconds:number)=>Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0");
const questionOptions=[["thu-5-1030","Thứ Năm, 10:30"],["thu-5-1130","Thứ Năm, 11:30"],["thu-6-1030","Thứ Sáu, 10:30"]] as const;
const levels:Record<string,string>={independent:"Độc lập",assisted:"Có hỗ trợ",insufficient:"Chưa đủ dữ liệu"};
const monthFormat=new Intl.DateTimeFormat("en",{timeZone:"Europe/Berlin",month:"numeric"});

export function SpeakingPractice({subjectId,assignmentId,pinRequired,assessmentAvailable}:{
  subjectId:string;assignmentId:string|null;pinRequired:boolean;assessmentAvailable:boolean;
}) {
  const {ui:call,audio}=useSpeakingCall(subjectId,assignmentId);
  const [consent,setConsent]=useState(false);
  const [adultCode,setAdultCode]=useState('');
  const [answer,setAnswer]=useState<string|null>(null);
  const [previewTime]=useState(Date.now);
  const month=Number(monthFormat.format(new Date(call.session?.startedAt ?? previewTime)))-1;
  const position=(month%3)*50+"% "+Math.floor(month/3)*100/3+"%";
  const inCall=["connecting","active","network","ending"].includes(call.phase);
  const glass="lh-glass-control";
  return <section aria-label="Gọi Bột" className="mt-5 border-t border-rule pt-5">
    <audio ref={audio} autoPlay playsInline aria-hidden="true" />
    {call.phase==="ready" && <div className="space-y-3">
      <label className="flex items-start gap-3 leading-6">
        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={consent} onChange={event=>setConsent(event.target.checked)} />
        <span>Tôi đồng ý bật mic và gửi âm thanh cuộc gọi đến OpenAI. Bột là giọng AI. Ứng dụng chỉ lưu nhận xét, còn phụ đề chỉ hiện tạm thời.</span>
      </label>
      {pinRequired && <label className="block leading-6">
        Mã người lớn
        <input type="password" autoComplete="off" maxLength={128} value={adultCode} onChange={event=>setAdultCode(event.target.value)}
          className="mt-1 block min-h-11 w-full rounded-md border border-rule bg-panel px-2" />
      </label>}
      <button type="button" className={buttonClass("primary",glass)} disabled={!consent || (pinRequired && adultCode.length<12)}
        onClick={()=>{void call.connect(false,pinRequired ? adultCode : undefined);setAdultCode('');}}>Bắt đầu gọi</button>
    </div>}
    {inCall && <>
      <div className="speaking-stage">
        <div className="speaking-portrait" style={{backgroundPosition:position}} data-speaking={call.talking || undefined} aria-hidden="true" />
        <time className="speaking-time" aria-label="Thời gian còn lại">{clockLabel(call.remaining)}</time>
      </div>
      <p className="mt-3 text-center text-sm text-muted" role="status">
        {call.phase==="connecting" ? "Đang kết nối…" : call.phase==="network" ? "Mất kết nối." :
          call.phase==="ending" ? "Đang xác nhận cuộc gọi đã kết thúc…" : call.talking ? "Bột đang nói" : "Đang nghe"}
      </p>
      {assessmentAvailable && call.phase==="active" && <p className="mt-1 text-center text-sm text-muted">
        Chờ Bột trả lời rồi bấm Kết thúc.
      </p>}
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        {call.phase==="active" && <>
          <button type="button" className={buttonClass("secondary",glass)} aria-pressed={call.muted} onClick={call.toggleMute}>
            {call.muted ? "Bật mic" : "Tắt mic"}
          </button>
          <button type="button" className={buttonClass("secondary",glass)} aria-pressed={call.cc}
            onClick={()=>void call.toggleCaptions()}>Phụ đề</button>
          {call.allowAudio && <button type="button" className={buttonClass("secondary",glass)} onClick={call.startAudio}>Bật âm thanh</button>}
        </>}
        {call.phase==="network" && <button type="button" className={buttonClass("secondary",glass)} disabled={!call.remaining}
          onClick={()=>void call.connect(true)}>Nối lại</button>}
        {call.phase!=="ending" && <button type="button" className={buttonClass("primary",glass)} onClick={()=>void call.close(true)}>Kết thúc</button>}
        {call.phase==="ending" && <button type="button" className={buttonClass("secondary",glass)} onClick={()=>void call.close(false)}>Kiểm tra kết thúc</button>}
      </div>
    </>}
    {!!call.captions.length && call.phase==="active" && call.cc &&
      <details className="my-4" open>
        <summary className="min-h-11 cursor-pointer content-center font-medium">Phụ đề tạm thời</summary>
        <ol className="space-y-1 break-words text-sm leading-6">
          {call.captions.map(({who,at,text},index)=><li key={who+at+index}><strong>{who==="bot" ? "Bột" : "Bạn"}</strong> {text}</li>)}
        </ol>
      </details>}
    {call.phase==="review" && <div className="space-y-4">
      {call.reviewAvailable && !call.reviewCaptions.length && <button type="button" className={buttonClass("secondary",glass)}
        onClick={()=>void call.showReviewCaptions()}>Xem lại phụ đề tạm thời</button>}
      {!!call.reviewCaptions.length && <ol className="space-y-1 break-words text-sm leading-6" aria-label="Phụ đề sau cuộc gọi">
        {call.reviewCaptions.map(({who,at,text},index)=><li key={who+at+index}><strong>{who==="bot" ? "Bột" : "Bạn"} </strong>{text}</li>)}
      </ol>}
      {assessmentAvailable && <fieldset className="space-y-1">
        <legend className="font-print text-2xl">Bạn nghe được lịch nào?</legend>
        {questionOptions.map(([value,label])=><label key={value} className="flex min-h-11 items-center gap-2">
          <input type="radio" name="speaking-time" checked={answer===value} onChange={()=>setAnswer(value)} />{label}
        </label>)}
        <label className="flex min-h-11 items-center gap-2"><input type="radio" name="speaking-time"
          checked={answer==="unsure"} onChange={()=>setAnswer("unsure")} />Chưa nghe rõ</label>
      </fieldset>}
      <div className="flex flex-wrap gap-2">
        {assignmentId && assessmentAvailable && <button type="button" disabled={call.saving || !answer} className={buttonClass("primary",glass)}
          onClick={()=>void call.save(answer==="unsure" ? null : answer,true)}>Xong bài</button>}
        <button type="button" disabled={call.saving} className={buttonClass("secondary",glass)}
          onClick={()=>void call.save(answer==="unsure" ? null : answer,false)}>Lưu nhận xét</button>
      </div>
    </div>}
    {call.result && <div className="space-y-2" role="status">
      <h2 className="font-print text-2xl">{levels[call.result.level] ?? "Nhận xét"}</h2>
      <p>{call.result.feedback}</p>
      <p className="text-sm text-muted">{call.result.completedAssignment ? "Đã lưu nhận xét và hoàn thành bài Nói." : "Đã lưu nhận xét."}</p>
    </div>}
    {call.error && <p className="mt-3 text-brick" role="alert">{call.error}</p>}
  </section>;
}
