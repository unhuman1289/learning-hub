"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { MonthlyBotAvatar } from "./monthly-bot-avatar";
import { LiveCaptions } from "./speaking-live-captions";
import { SpeakingResultView } from "./speaking-result";
import { SketchIcon } from "./sketch-icons";
import { buttonClass } from "./ui";
import { apiJson } from "./api";
import { useSpeakingCall } from "./use-speaking-call";
import { OPEN_SPEAKING_SETTINGS, speakingBlockMessage, type SpeakingDay } from "../../lib/speaking/contracts";
import "./speaking-practice.css";

const clockLabel=(seconds:number)=>Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0");
const questionOptions=[["thu-5-1030","Thứ Năm, 10:30"],["thu-5-1130","Thứ Năm, 11:30"],["thu-6-1030","Thứ Sáu, 10:30"]] as const;
type PreviousCall={pending:boolean;uncertain?:boolean;canClose?:boolean;today?:SpeakingDay};
export type OwnerSetup={steppedUp:boolean;signedIn?:boolean;consent?:boolean;ready?:boolean};
export type LatestCall={id:string;phase:string;saved:boolean};
const previousEndpoint="/api/speaking/calls/pending";
const previousErrorText="Chưa kiểm tra được phiên cũ.";
async function readPrevious(options?: Parameters<typeof apiJson>[1]) {
  const value=await apiJson<PreviousCall>(previousEndpoint,options);
  if (typeof value?.pending!=="boolean") throw new Error(previousErrorText);
  return value;
}
const monthFormat=new Intl.DateTimeFormat("en",{timeZone:"Europe/Berlin",month:"numeric"});
const openSettings=()=>window.dispatchEvent(new CustomEvent(OPEN_SPEAKING_SETTINGS));

/**
 * The call part of a Speak exercise. Before a call: only Start, with today's count in small print (or the reason a
 * call cannot start). On the owner pilot, consent and the browser sign-in live in Settings; a missing setup shows one
 * link there instead of Start. After a call: the result, with the transcript-based check and the microphone-based
 * delivery measures shown apart.
 */
export function SpeakingPractice({subjectId,assignmentId,assessmentAvailable,completable=assessmentAvailable,role,language,owner,latestCall}:{
  subjectId:string;assignmentId:string|null;assessmentAvailable:boolean;completable?:boolean;role:string;language:string;
  owner?:OwnerSetup;latestCall?:LatestCall;
}) {
  // A refusal at Start (consent withdrawn or sign-in ended meanwhile) holds until Settings reports a change, which
  // reloads the exercise and so brings a new `owner` object.
  const [refusedFor,setRefusedFor]=useState<OwnerSetup|null>(null);
  const currentOwner=useRef(owner);
  useEffect(()=>{currentOwner.current=owner;},[owner]);
  const needSetup=useCallback(()=>setRefusedFor(currentOwner.current ?? null),[]);
  const setupNeeded=!!owner && (!owner.ready || refusedFor===owner);
  const {ui:call,audio,remoteLevel}=useSpeakingCall(subjectId,assignmentId,owner ? needSetup : undefined);
  // Household path only (switched off in production): it has no Settings consent, so it keeps its one box.
  const [consent,setConsent]=useState(false);
  const [answer,setAnswer]=useState<string|null>(null);
  const [previous,setPrevious]=useState<PreviousCall>();
  const [checking,setChecking]=useState(false);
  const [previousError,setPreviousError]=useState("");
  const [earlier,setEarlier]=useState<"idle"|"locked"|"opening">("idle");
  useEffect(()=>{
    if (call.phase!=="ready" || setupNeeded) return;
    const controller=new AbortController();
    void readPrevious({signal:controller.signal}).then(value=>{
      if (!controller.signal.aborted) setPrevious(value);
    }).catch(()=>{
      if (!controller.signal.aborted) setPreviousError(previousErrorText);
    });
    return ()=>controller.abort();
  },[call.phase,setupNeeded]);
  // Owner pilot: a call that ended by leaving the page or by the time limit is evaluated when the exercise is opened
  // again. The household path keeps its earlier behaviour (a fresh ready view).
  const {openPrevious}=call;
  const ownerPilot=!!owner;
  useEffect(()=>{
    if (!ownerPilot || !latestCall || latestCall.saved || latestCall.phase!=="closed") return;
    void openPrevious(latestCall.id,false).then(state=>{ if (state==="locked") setEarlier("locked"); });
  },[latestCall,openPrevious,ownerPilot]);
  async function showEarlier() {
    if (!latestCall) return;
    setEarlier("opening");
    const state=await call.openPrevious(latestCall.id,!!owner?.signedIn);
    setEarlier(state==="locked" ? "locked" : "idle");
    if (state==="locked" && owner && !owner.signedIn) needSetup();
  }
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
  // Discussion and free practice need no answer from the learner: show the result as soon as the call is confirmed closed.
  const {save}=call;
  const autoSaved=useRef<string|null>(null);
  const callId=call.phase==="review" ? call.session?.id ?? latestCall?.id ?? null : null;
  useEffect(()=>{
    if (call.phase!=="review" || assessmentAvailable || !callId || autoSaved.current===callId) return;
    autoSaved.current=callId;
    void save(null);
  },[assessmentAvailable,call.phase,callId,save]);
  useEffect(()=>{
    if (call.phase==="result") document.getElementById("speaking-result-heading")?.focus();
  },[call.phase]);
  const blocked=checking || !previous || !!previousError || previous.pending || spent;
  const canStart=!blocked && (!!owner || consent);
  const completedNow=!!call.result?.completedAssignment;
  return <section aria-label="Gọi Bột" className="mt-4 border-t border-rule pt-4">
    <audio ref={audio} autoPlay playsInline aria-hidden="true" />
    {call.phase==="ready" && (setupNeeded ? <div className="lh-speaking-setup">
      <p>{speakingBlockMessage({reason:"setup"})}</p>
      <button type="button" className={buttonClass("primary","lh-cta")} onClick={openSettings}>Mở Cài đặt Bài Nói</button>
    </div> : <div className="space-y-3">
      {!owner && <label className="flex min-h-11 items-start gap-3 leading-6">
        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={consent} onChange={event=>setConsent(event.target.checked)} />
        <span>Tôi đồng ý bật mic và gửi âm thanh tới OpenAI. Bột là giọng AI. Theo chính sách lưu giữ mặc định, OpenAI có thể giữ nội dung trong nhật ký an toàn tối đa 30 ngày. Chỉ luyện hội thoại giả định; không nói thông tin riêng tư hoặc dữ liệu bệnh nhân. Phòng học lưu nhận xét, không ghi âm hay lưu toàn bộ bản chép lời.</span>
      </label>}
      {previousError ? <div className="space-y-2">
          <p role="alert">{previousError}</p>
          <button type="button" className={buttonClass("secondary","lh-cta")} onClick={()=>void checkPrevious(false)}>Kiểm tra lại</button>
        </div> : previous?.pending ? <div className="space-y-2">
          <p role="status">{previous.uncertain ? "Chưa xác nhận được cuộc gọi cũ đã đóng. Mic ở trang này đang tắt." : "Hồ sơ còn một cuộc gọi đang mở."}</p>
          <button type="button" className={buttonClass("secondary","lh-cta")} disabled={checking}
            onClick={()=>void checkPrevious(previous.canClose===true)}>{previous.canClose ? "Kết thúc cuộc gọi cũ" : "Kiểm tra lại"}</button>
        </div> : null}
      {spent && today && <p role="status" className="leading-6">{speakingBlockMessage({reason:"quota",...today})}</p>}
      {!previous?.pending && <div className="lh-speaking-start">
        <button type="button" className={buttonClass("primary","lh-cta")} disabled={!canStart} aria-describedby="speaking-today"
          onClick={()=>{
            if (!canStart || document.hidden) return;
            setPrevious(undefined);
            void call.connect();
          }}>Bắt đầu gọi</button>
        <p id="speaking-today" className="text-sm text-muted" aria-live="polite">
          {!previous && !previousError ? "Đang kiểm tra lượt hôm nay…" : today && !spent ? `Còn ${today.limit-today.used}/${today.limit} lượt hôm nay · tối đa 5 phút` : ""}
        </p>
      </div>}
      {owner && latestCall && (latestCall.saved || earlier!=="idle") && <button type="button" className="lh-text-button min-h-11" disabled={earlier==="opening"}
        onClick={()=>void showEarlier()}>{earlier==="opening" ? "Đang mở kết quả…" : "Xem kết quả lượt trước"}</button>}
    </div>)}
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
    {call.phase==="review" && (assessmentAvailable ? <form className="space-y-3" onSubmit={event=>{event.preventDefault();if (answer) void call.save(answer==="unsure" ? null : answer);}}>
      {/* Reading the captions before answering is allowed and recorded as help (the answer counts as assisted). */}
      {call.reviewAvailable && !call.reviewCaptions.length && <button type="button" className={buttonClass("secondary","lh-cta")}
        onClick={()=>void call.showReviewCaptions()}>Xem lại phụ đề tạm thời</button>}
      {!!call.reviewCaptions.length && <ol className="space-y-1 break-words text-sm leading-6" aria-label="Phụ đề sau cuộc gọi">
        {call.reviewCaptions.map(({who,at,text},index)=><li key={who+at+index}><strong>{who==="bot" ? "Bột" : "Bạn"} </strong>{text}</li>)}
      </ol>}
      <fieldset className="space-y-1">
        <legend className="font-print text-2xl">Bạn nghe được lịch nào?</legend>
        {questionOptions.map(([value,label])=><label key={value} className="flex min-h-11 items-center gap-2">
          <input type="radio" name="speaking-time" checked={answer===value} onChange={()=>setAnswer(value)} />{label}
        </label>)}
        <label className="flex min-h-11 items-center gap-2"><input type="radio" name="speaking-time"
          checked={answer==="unsure"} onChange={()=>setAnswer("unsure")} />Chưa nghe rõ</label>
      </fieldset>
      <button type="submit" disabled={call.saving || !answer} className={buttonClass("primary","lh-cta")}>{call.saving ? "Đang chấm…" : "Xem kết quả"}</button>
    </form> : call.error ? <button type="button" className={buttonClass("secondary","lh-cta")} disabled={call.saving}
        onClick={()=>void call.save(null)}>Thử lại</button>
      : <p role="status">Đang chấm kết quả…</p>)}
    {call.phase==="result" && call.result && <SpeakingResultView result={call.result} transcript={call.transcript} actions={<>
      {assignmentId && completable && call.result.level!=="insufficient" && !completedNow &&
        <button type="button" disabled={call.saving} className={buttonClass("primary","lh-cta")} onClick={()=>void call.complete()}>Xong bài</button>}
      {completedNow && <p role="status">Đã hoàn thành bài Nói.</p>}
      {!(assignmentId && completedNow) && <button type="button" className={buttonClass("secondary","lh-cta")}
        onClick={()=>{setAnswer(null);setPrevious(undefined);setPreviousError("");setConsent(false);setEarlier("idle");call.startOver();}}>Gọi lượt mới</button>}
    </>} />}
    {!inCall && call.error && <p className="mt-3 text-brick" role="alert">{call.error}</p>}
  </section>;
}
