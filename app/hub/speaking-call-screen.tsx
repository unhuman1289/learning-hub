"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { SpeakingLocale, SpeakingPracticeAid } from "../../lib/speaking/contracts";
import { MonthlyBotAvatar } from "./monthly-bot-avatar";
import { SketchIcon } from "./sketch-icons";
import { LiveCaptions } from "./speaking-live-captions";
import type { useSpeakingCall } from "./use-speaking-call";

type Call = ReturnType<typeof useSpeakingCall>["ui"];
export type CallBrief = {title:string;goal:string;locale:SpeakingLocale;language:string;aid?:SpeakingPracticeAid};
const monthFormat=new Intl.DateTimeFormat("en",{timeZone:"Europe/Berlin",month:"numeric"});

function callState(call:Call) {
  if (call.phase==="connecting") return "Đang kết nối…";
  if (call.phase==="network") return "Mất kết nối.";
  if (call.phase==="ending") return "Đang xác nhận cuộc gọi đã kết thúc…";
  if (call.unstable) return "Kết nối chập chờn, đang chờ nối lại…";
  if (call.talking) return "Bột đang nói";
  return call.muted ? "Mic đang tắt" : "Đang nghe";
}

function CallHints({brief,close,focusTitle}:{brief:CallBrief;close:()=>void;focusTitle:boolean}) {
  const [sample,setSample]=useState(false);
  const heading=useRef<HTMLHeadingElement>(null);
  const body=useRef<HTMLDivElement>(null);
  useEffect(()=>{ if (focusTitle) heading.current?.focus({preventScroll:true}); },[focusTitle]);
  useLayoutEffect(()=>{
    if (body.current) body.current.scrollTop=sample ? body.current.scrollHeight : 0;
  },[sample]);
  return <section id="speaking-hints" className="speaking-hints" aria-labelledby="speaking-hints-title">
    <header>
      <h3 id="speaking-hints-title" ref={heading} tabIndex={-1}>Gợi ý cho lượt nói</h3>
      <button type="button" className="speaking-dismiss" aria-label="Đóng gợi ý" onClick={close}><SketchIcon name="close" size={17}/></button>
    </header>
    <div ref={body} className="speaking-hint-body" tabIndex={0} role="group" aria-label="Nội dung gợi ý">
      <p className="speaking-goal"><strong>Mục tiêu</strong> {brief.goal}</p>
      <p>{brief.aid?.intent ?? "Chọn một ý bạn muốn nói trong tình huống này."}</p>
      {!!brief.aid?.starters?.length && <ul className="speaking-starters" lang={brief.locale} aria-label="Mảnh câu">
        {brief.aid.starters.map(fragment=><li key={fragment}>{fragment}</li>)}
      </ul>}
      {brief.aid?.frame && <>
        <button type="button" className="speaking-sample-toggle" aria-expanded={sample} onClick={()=>setSample(!sample)}>
          <SketchIcon name="chevron" size={15}/>{sample ? "Ẩn câu mẫu" : "Xem câu mẫu"}
        </button>
        {sample && <p className="speaking-sample" lang={brief.locale}>{brief.aid.frame}</p>}
      </>}
    </div>
  </section>;
}

export function SpeakingCallScreen({call,remoteLevel,brief}:{call:Call;remoteLevel:RefObject<number>;brief:CallBrief}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const hintsButton=useRef<HTMLButtonElement>(null);
  const [hintsOpenedBy,setHintsOpenedBy]=useState<"keyboard"|"pointer"|null>(null);
  useLayoutEffect(()=>{
    const screen=dialog.current;
    const viewport=document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const before=viewport?.content ?? "";
    const directives=before.split(",").filter(value=>value.trim() && !/^viewport-fit\s*=/i.test(value.trim()));
    const during=[...directives,"viewport-fit=cover"].join(", ");
    if (viewport) viewport.content=during;
    screen?.showModal();
    screen?.focus({preventScroll:true});
    return ()=>{
      if (screen?.open) screen.close();
      if (viewport && viewport.content===during) viewport.content=before;
    };
  },[]);
  const active=call.phase==="active";
  const captions=active && call.cc;
  const hints=active && hintsOpenedBy!==null;
  const month=call.session && monthFormat.format(new Date(call.session.startedAt)).padStart(2,"0");
  const portraitUrl=month && `/speaking/months/m${month}.webp`;
  const duration=String(Math.floor(call.remaining/60)).padStart(2,"0")+":"+String(call.remaining%60).padStart(2,"0");
  return <dialog ref={dialog} tabIndex={-1} className="speaking-screen" aria-labelledby="speaking-live-heading" onCancel={event=>event.preventDefault()}>
    <div className="speaking-frame" data-reading={captions || hints || undefined}
      style={portraitUrl ? {"--speaking-portrait":`url(${portraitUrl})`} as CSSProperties : undefined}>
      <header className="speaking-call-header">
        <div className="speaking-screen-heading">
          <h2 id="speaking-live-heading">Bột</h2><p>{brief.language} · {brief.title}</p>
        </div>
        <time className="speaking-time" aria-label="Thời gian còn lại">{duration}</time>
      </header>
      <div className="speaking-stage">
        {month && portraitUrl && <div className="speaking-monthly-art" aria-hidden="true">
          <div className="speaking-portrait" />
          {active && <MonthlyBotAvatar key={month} month={month} portraitUrl={portraitUrl} level={remoteLevel} />}
        </div>}
        <div className="speaking-overlay">
          <p className="speaking-state" data-connected={active && !call.unstable || undefined} role="status">{callState(call)}</p>
          {active && call.allowAudio && <button type="button" aria-label="Bật âm thanh" onClick={call.startAudio}>
            <SketchIcon name="speaker" size={17}/>Bật loa</button>}
          {call.phase==="network" && <button type="button" disabled={!call.remaining}
            onClick={()=>{setHintsOpenedBy(null);void call.connect(true);}}>Nối lại</button>}
        </div>
      </div>
      {(captions || hints) && <div className="speaking-reading">
        {captions && <LiveCaptions captions={call.captions}/>}
        {hints && <CallHints brief={brief} focusTitle={hintsOpenedBy==="keyboard"} close={()=>{
          setHintsOpenedBy(null);
          hintsButton.current?.focus({preventScroll:true});
        }}/>}
      </div>}
      {call.error && <p className="speaking-error" role="alert">{call.error}</p>}
      <div className="speaking-controls" role="group" aria-label="Điều khiển cuộc gọi">
        <button type="button" disabled={!active} aria-label={call.muted ? "Bật mic" : "Tắt mic"}
          aria-pressed={call.muted} onClick={call.toggleMute}>
          <span><SketchIcon name="mic" size={20}/></span>{call.muted ? "Mic tắt" : "Mic"}
        </button>
        <button type="button" disabled={!active} aria-label="Phụ đề" aria-pressed={captions} onClick={()=>void call.toggleCaptions()}>
          <span><SketchIcon name="captions" size={20}/></span>Phụ đề
        </button>
        <button type="button" ref={hintsButton} disabled={!active} aria-label="Gợi ý" aria-pressed={hints}
          aria-expanded={hints} aria-controls={hints ? "speaking-hints" : undefined} onClick={async event=>{
            if (hints) { setHintsOpenedBy(null); return; }
            const openedBy=event.detail===0 ? "keyboard" : "pointer";
            if (call.session?.rubricVersion!==2 || await call.recordHint()) setHintsOpenedBy(openedBy);
          }}>
          <span><SketchIcon name="bulb" size={20}/></span>Gợi ý
        </button>
        {call.phase==="ending" ? <button type="button" onClick={()=>void call.close(false)} aria-label="Kiểm tra kết thúc">
          <span><SketchIcon name="refresh" size={20}/></span>Kiểm tra
        </button> : <button type="button" className="speaking-hangup" onClick={()=>void call.close(true)}>
          <span><SketchIcon name="hangup" size={20}/></span>Kết thúc
        </button>}
      </div>
    </div>
  </dialog>;
}
