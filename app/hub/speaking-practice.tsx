"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { lockOwnerStepUp, OwnerStepUp } from "./speaking-owner-step-up";
import { MonthlyBotAvatar } from "./monthly-bot-avatar";
import { LiveCaptions } from "./speaking-live-captions";
import { SketchIcon } from "./sketch-icons";
import { buttonClass } from "./ui";
import { apiJson } from "./api";
import { useSpeakingCall } from "./use-speaking-call";
import { speakingBlockMessage, type SpeakingDay } from "../../lib/speaking/contracts";
import "./speaking-practice.css";

const clockLabel=(seconds:number)=>Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0");
const questionOptions=[["thu-5-1030","Thứ Năm, 10:30"],["thu-5-1130","Thứ Năm, 11:30"],["thu-6-1030","Thứ Sáu, 10:30"]] as const;
const levels:Record<string,string>={independent:"Độc lập",assisted:"Có hỗ trợ",insufficient:"Chưa đủ dữ liệu"};
type PreviousCall={pending:boolean;uncertain?:boolean;canClose?:boolean;today?:SpeakingDay};
const previousEndpoint="/api/speaking/calls/pending";
const previousErrorText="Chưa kiểm tra được phiên cũ.";
async function readPrevious(options?: Parameters<typeof apiJson>[1]) {
  const value=await apiJson<PreviousCall>(previousEndpoint,options);
  if (typeof value?.pending!=="boolean") throw new Error(previousErrorText);
  return value;
}
const monthFormat=new Intl.DateTimeFormat("en",{timeZone:"Europe/Berlin",month:"numeric"});

export function SpeakingPractice({subjectId,assignmentId,assessmentAvailable,completable=assessmentAvailable,role,language,owner}:{
  subjectId:string;assignmentId:string|null;assessmentAvailable:boolean;completable?:boolean;role:string;language:string;owner?:{steppedUp:boolean};
}) {
  const [steppedUp,setSteppedUp]=useState(owner?.steppedUp===true);
  const needStepUp=useCallback(()=>setSteppedUp(false),[]);
  const {ui:call,audio,remoteLevel}=useSpeakingCall(subjectId,assignmentId,owner ? needStepUp : undefined);
  const [consent,setConsent]=useState(false);
  const [retention,setRetention]=useState(false);
  // A new or renewed permit always starts at unticked consent; it never opens the mic by itself.
  const ownerReady=useCallback(()=>{setSteppedUp(true);setConsent(false);setRetention(false);},[]);
  const [lockError,setLockError]=useState("");
  const [answer,setAnswer]=useState<string|null>(null);
  const [previous,setPrevious]=useState<PreviousCall>();
  const [checking,setChecking]=useState(false);
  const [previousError,setPreviousError]=useState("");
  useEffect(()=>{
    if (call.phase!=="ready") return;
    const controller=new AbortController();
    void readPrevious({signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) setPrevious(value);
    }).catch(()=>{
      if (!controller.signal.aborted) setPreviousError(previousErrorText);
    });
    return ()=>controller.abort();
  },[call.phase]);
  async function checkPrevious(end:boolean) {
    setChecking(true);
    setPreviousError("");
    try {
      const current=await readPrevious(end ? {method:"POST",json:{action:"end"}} : undefined);
      setPrevious(current);
    } catch {setPreviousError(previousErrorText);}
    finally {setChecking(false);}
  }
  const today=call.phase==="ready" ? previous?.today : undefined;
  const spent=!!today && today.used>=today.limit;
  const month=call.session && monthFormat.format(new Date(call.session.startedAt)).padStart(2,"0");
  const portraitUrl=month && `/speaking/months/m${month}.webp`;
  const inCall=["connecting","active","network","ending"].includes(call.phase);
  const glass="lh-glass-control";
  const callScreen=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog=callScreen.current;
    if (!inCall || !dialog) return;
    dialog.showModal();
    return ()=>{ if (dialog.open) dialog.close(); };
  },[inCall]);
  return <section aria-label="Gọi Bột" className="mt-4 border-t border-rule pt-4">
    <audio ref={audio} autoPlay playsInline aria-hidden="true" />
    {call.phase==="ready" && owner && !steppedUp && <OwnerStepUp resume onDone={ownerReady} />}
    {call.phase==="ready" && (!owner || steppedUp) && <div className="space-y-3">
      {owner ? <>
        <label className="flex min-h-11 items-start gap-3 leading-6">
          <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={consent} onChange={event=>setConsent(event.target.checked)} />
          <span>Tôi đồng ý bật mic cho cuộc gọi này và gửi giọng nói tới OpenAI. Bột là giọng AI. Chỉ luyện hội thoại giả định, không nói thông tin riêng tư hay dữ liệu bệnh nhân.</span>
        </label>
        <label className="flex min-h-11 items-start gap-3 leading-6">
          <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={retention} onChange={event=>setRetention(event.target.checked)} />
          <span>Tôi hiểu nhật ký chống lạm dụng của OpenAI có thể giữ nội dung tối đa 30 ngày (lâu hơn nếu luật buộc). Đây là lưu giữ mặc định, không phải chế độ không lưu dữ liệu (ZDR). Phòng học không ghi âm, không lưu bản chép lời; chỉ lưu nhận xét ngắn.</span>
        </label>
      </> : <label className="flex min-h-11 items-start gap-3 leading-6">
        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={consent} onChange={event=>setConsent(event.target.checked)} />
        <span>Tôi đồng ý bật mic và gửi âm thanh tới OpenAI. Bột là giọng AI. Theo chính sách lưu giữ mặc định, OpenAI có thể giữ nội dung trong nhật ký an toàn tối đa 30 ngày. Chỉ luyện hội thoại giả định; không nói thông tin riêng tư hoặc dữ liệu bệnh nhân. Phòng học lưu nhận xét, không ghi âm hay lưu toàn bộ bản chép lời.</span>
      </label>}
      {checking || (!previous && !previousError) ? <p role="status">Đang kiểm tra cuộc gọi cũ…</p>
        : previousError ? <div className="space-y-2">
          <p role="alert">{previousError}</p>
          <button type="button" className={buttonClass("secondary","lh-cta")} onClick={()=>void checkPrevious(false)}>Kiểm tra lại</button>
        </div> : previous?.pending ? <div className="space-y-2">
          <p role="status">{previous.uncertain ? "Chưa xác nhận được cuộc gọi cũ đã đóng. Mic ở trang này đang tắt." : "Hồ sơ còn một cuộc gọi đang mở."}</p>
          <button type="button" className={buttonClass("secondary","lh-cta")}
            onClick={()=>void checkPrevious(previous.canClose===true)}>{previous.canClose ? "Kết thúc cuộc gọi cũ" : "Kiểm tra lại"}</button>
        </div> : null}
      {today && !previous?.pending && <p role="status" className="text-sm leading-6">{spent
        ? speakingBlockMessage({reason:"quota",...today}) : `Lượt gọi hôm nay: ${today.used}/${today.limit}. Mỗi lượt tối đa 5 phút.`}</p>}
      {!previous?.pending && <button type="button" className={buttonClass("primary","lh-cta")}
        disabled={!consent || (!!owner && !retention) || checking || !!previousError || previous?.pending!==false || spent}
        onClick={()=>{
          if (!consent || (owner && !retention) || checking || previousError || previous?.pending!==false || spent || document.hidden) return;
          setPrevious(undefined);
          void call.connect();
        }}>Bắt đầu gọi</button>}
      {owner && <button type="button" className="lh-text-button min-h-11" onClick={()=>{
        setLockError("");
        // Show it locked only after the server has removed this browser's step-up.
        void lockOwnerStepUp().then(()=>setSteppedUp(false)).catch(()=>setLockError("Chưa khóa được. Hãy thử lại."));
      }}>Khóa lại</button>}
      {lockError && <p role="alert" className="text-brick">{lockError}</p>}
    </div>}
    {inCall && <dialog ref={callScreen} className="speaking-screen" aria-labelledby="speaking-live-heading" onCancel={event=>event.preventDefault()}>
      <div className="speaking-frame">
        <div className="speaking-stage" style={portraitUrl ? {"--speaking-portrait":`url(${portraitUrl})`} as CSSProperties : undefined}>
          {month && portraitUrl && <div className="speaking-monthly-art" aria-hidden="true">
            <div className="speaking-portrait" />
            {call.phase==="active" && <MonthlyBotAvatar key={month} month={month} portraitUrl={portraitUrl} level={remoteLevel} />}
          </div>}
          <div className="speaking-screen-heading">
            <h2 id="speaking-live-heading">Bột</h2><p>{role} · {language}</p>
          </div>
          <time className="speaking-time" aria-label="Thời gian còn lại">{clockLabel(call.remaining)}</time>
          <div className="speaking-overlay">
            <p className="speaking-state" data-talking={call.talking || undefined} role="status">
              {call.phase==="connecting" ? "Đang kết nối…" : call.phase==="network" ? "Mất kết nối." :
                call.phase==="ending" ? "Đang xác nhận cuộc gọi đã kết thúc…" : call.unstable ? "Kết nối chập chờn, đang chờ nối lại…" : call.talking ? "Bột đang nói" : "Đang nghe"}
            </p>
            {!!call.captions.length && call.phase==="active" && call.cc &&
              <LiveCaptions captions={call.captions} />}
          </div>
        </div>
        <div className="speaking-controls">
          {call.phase==="active" && <>
            <div className="speaking-control">
              <button type="button" className={buttonClass("secondary",glass)} aria-label={call.muted ? "Bật mic" : "Tắt mic"}
                aria-pressed={call.muted} onClick={call.toggleMute}><SketchIcon name="mic" size={21}/></button>
              <span aria-hidden="true">{call.muted ? "Mic tắt" : "Mic"}</span>
            </div>
            {call.allowAudio && <div className="speaking-control">
              <button type="button" className={buttonClass("secondary",glass)} aria-label="Bật âm thanh" onClick={call.startAudio}>
                <SketchIcon name="speaker" size={21}/></button>
              <span aria-hidden="true">Bật loa</span>
            </div>}
            <div className="speaking-control">
              <button type="button" className={buttonClass("secondary",glass)} aria-label="Phụ đề" aria-pressed={call.cc}
                onClick={()=>void call.toggleCaptions()}><SketchIcon name="captions" size={21}/></button>
              <span aria-hidden="true">Phụ đề</span>
            </div>
          </>}
          {call.phase==="network" && <button type="button" className={buttonClass("secondary",glass)} disabled={!call.remaining}
            onClick={()=>void call.connect(true)}>Nối lại</button>}
          {call.phase!=="ending" && <div className="speaking-control">
            <button type="button" className={buttonClass("primary",glass+" speaking-hangup")} aria-label="Kết thúc" onClick={()=>void call.close(true)}>
              <SketchIcon name="close" size={21}/></button>
            <span aria-hidden="true">Kết thúc</span>
          </div>}
          {call.phase==="ending" && <button type="button" className={buttonClass("secondary",glass)} onClick={()=>void call.close(false)}>Kiểm tra kết thúc</button>}
        </div>
      </div>
      {call.error && <p className="mt-3 text-center" role="alert">{call.error}</p>}
    </dialog>}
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
        {assignmentId && completable && <button type="button" disabled={call.saving || (assessmentAvailable && !answer)} className={buttonClass("primary",glass)}
          onClick={()=>void call.save(answer==="unsure" ? null : answer,true)}>Xong bài</button>}
        <button type="button" disabled={call.saving} className={buttonClass("secondary",glass)}
          onClick={()=>void call.save(answer==="unsure" ? null : answer,false)}>Lưu nhận xét</button>
      </div>
    </div>}
    {call.result && <div className="lh-speaking-feedback space-y-2" role="status">
      <p className="lh-kicker">Sau cuộc gọi</p>
      <h2>{levels[call.result.level] ?? "Nhận xét"}</h2>
      <p className="whitespace-pre-line">{call.result.feedback}</p>
      <p className="text-sm text-muted">{call.result.completedAssignment ? "Đã lưu nhận xét và hoàn thành bài Nói." : "Đã lưu nhận xét."}</p>
      {/* A new call starts from unticked consent and its own Start tap; the page shows today's count first. */}
      {!(assignmentId && call.result.completedAssignment) && <button type="button" className={buttonClass("secondary",glass)}
        onClick={()=>{setConsent(false);setRetention(false);setPrevious(undefined);setPreviousError("");call.startOver();}}>Gọi lượt mới</button>}
    </div>}
    {!inCall && call.error && <p className="mt-3 text-brick" role="alert">{call.error}</p>}
  </section>;
}
