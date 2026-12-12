"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiJson } from "./api";
import { buttonClass } from "./ui";
import { SpeakingDeclarationSettings } from "./speaking-declaration-settings";
import { lockOwnerStepUp, OwnerStepUp, readOwnerState, signOutOwnerEverywhere, type OwnerState } from "./speaking-owner-step-up";
import { SPEAKING_SETUP_CHANGED } from "../../lib/speaking/contracts";
import { OWNER_CONSENT_NOTICE, OWNER_CONSENT_VERSION, ownerConsentHash } from "../../lib/speaking/owner-consent-notice";
import { AUDIO_FEEDBACK_NOTICE, AUDIO_FEEDBACK_VERSION, audioFeedbackHash } from "../../lib/speaking/audio-feedback-notice";

const stepUpUrl="/api/speaking/owner";
const dayFormat=new Intl.DateTimeFormat("vi-VN",{timeZone:"Europe/Berlin",day:"2-digit",month:"2-digit",year:"numeric"});
const changed=()=>window.dispatchEvent(new CustomEvent(SPEAKING_SETUP_CHANGED));

/**
 * Hồ sơ → Cài đặt cá nhân → Bài Nói. For the owner pilot profile (the server answers 404 for everyone else) this is the
 * one place for the browser sign-in, both sign-outs, and switching Speaking on or off with its data notice. Every other
 * profile keeps the existing self-declaration.
 */
export function SpeakingSettings({ownProfile,ownName,focus=false}:{ownProfile:string;ownName:string;focus?:boolean}) {
  const [state,setState]=useState<OwnerState|null|undefined>(undefined);
  const [version,setVersion]=useState(0);
  const [loadError,setLoadError]=useState("");
  useEffect(()=>{
    const request=new AbortController();
    readOwnerState(request.signal)
      .then(value=>{ if (!request.signal.aborted) {setState(value);setLoadError("");} })
      .catch((cause:Error)=>{
        if (request.signal.aborted) return;
        setState(current=>current===undefined ? null : current);
        setLoadError(cause.message);
      });
    return ()=>request.abort();
  },[version]);
  const reload=useCallback(()=>{setVersion(value=>value+1);changed();},[]);
  if (state===undefined) return <p role="status" className="mt-5 text-sm text-muted">Đang tải Bài Nói…</p>;
  if (state===null) return loadError ? <p role="alert" className="mt-5 text-sm">{loadError}</p>
    : <SpeakingDeclarationSettings key={ownProfile} ownProfile={ownProfile} ownName={ownName} />;
  return <OwnerSpeakingSettings state={state} ownName={ownName} reload={reload} focus={focus} />;
}

function OwnerSpeakingSettings({state,ownName,reload,focus}:{state:OwnerState;ownName:string;reload:()=>void;focus:boolean}) {
  const [busy,setBusy]=useState<"lock"|"everywhere"|"on"|"off"|"audio-on"|"audio-off"|null>(null);
  const [agreed,setAgreed]=useState(false);
  const [audioAgreed,setAudioAgreed]=useState(false);
  const [error,setError]=useState("");
  const [message,setMessage]=useState("");
  const heading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    if (!focus) return;
    heading.current?.scrollIntoView({block:"start"});
    heading.current?.focus();
  },[focus]);
  const consent=state.consent;
  const granted=!!consent?.granted;
  const signedIn=state.remembered || !!state.steppedUp;
  async function run(kind:NonNullable<typeof busy>,work:()=>Promise<unknown>,done:string) {
    if (busy) return;
    setBusy(kind);
    setError("");
    setMessage("");
    try {
      // Shown as changed only after the server confirms it.
      await work();
      setMessage(done);
      setAgreed(false);
      setAudioAgreed(false);
      reload();
    } catch (cause) {
      setError((cause as Error).message || "Chưa lưu được. Hãy thử lại.");
    } finally {setBusy(null);}
  }
  const switchOn=()=>run("on",async()=>{
    // A signed-in browser renews its own permit first: the grant needs this person's sign-in, not only the profile.
    if (!state.steppedUp) await apiJson(stepUpUrl,{method:"POST",json:{action:"resume"}});
    await apiJson(stepUpUrl,{method:"POST",json:{action:"consent",version:OWNER_CONSENT_VERSION,hash:await ownerConsentHash()}});
  },"Đã bật Bài Nói.");
  const switchOff=()=>run("off",()=>apiJson(stepUpUrl,{method:"POST",json:{action:"withdraw-consent"}}),
    "Đã tắt Bài Nói. Cuộc gọi đang mở (nếu có) đã được yêu cầu kết thúc.");
  const audioOn=()=>run("audio-on",async()=>{
    if (!state.steppedUp) await apiJson(stepUpUrl,{method:"POST",json:{action:"resume"}});
    await apiJson(stepUpUrl,{method:"POST",json:{action:"audio-consent",version:AUDIO_FEEDBACK_VERSION,hash:await audioFeedbackHash()}});
  },"Đã bật nhận xét phát âm (thử nghiệm).");
  const audioOff=()=>run("audio-off",()=>apiJson(stepUpUrl,{method:"POST",json:{action:"withdraw-audio-consent"}}),
    "Đã tắt nhận xét phát âm. Đoạn ghi đang giữ trên trang (nếu có) đã được xoá.");
  const audio=state.audioFeedback;
  const audioNotice=<ul className="lh-speaking-notice">{AUDIO_FEEDBACK_NOTICE.map(line=><li key={line}>{line}</li>)}</ul>;
  const status=granted ? signedIn ? "Đang bật." : "Đã đồng ý, nhưng trình duyệt này chưa đăng nhập." : "Đang tắt.";
  const notice=<ul className="lh-speaking-notice">{OWNER_CONSENT_NOTICE.map(line=><li key={line}>{line}</li>)}</ul>;
  return <section aria-labelledby="speaking-settings-heading" className="lh-speaking-settings mt-5 grid gap-3 border-t border-line pt-4 text-ink">
    <h3 id="speaking-settings-heading" ref={heading} tabIndex={-1} className="font-semibold">Bài Nói</h3>
    <p role="status" className="text-sm">{status} Áp dụng cho hồ sơ {ownName}{state.notebook ? <>, sổ {state.notebook}</> : null}.</p>

    <div className="grid gap-2">
      <h4 className="text-sm font-semibold">Trình duyệt này</h4>
      {state.remembered ? <>
        <p className="text-sm leading-6">Đã đăng nhập, không cần mã cho từng cuộc gọi. Tự gia hạn mỗi lần dùng{state.rememberedUntil ? `; nếu bỏ không, hết hạn ngày ${dayFormat.format(new Date(state.rememberedUntil))}` : ""}.</p>
        <div><button type="button" disabled={!!busy} className="notebook-button" onClick={()=>void run("lock",lockOwnerStepUp,"Đã đăng xuất trên máy này.")}>
          {busy==="lock" ? "Đang đăng xuất…" : "Đăng xuất trên máy này"}</button></div>
      </> : state.steppedUp ? <>
        <p className="text-sm leading-6">Đã xác minh trong 15 phút; trình duyệt này không được ghi nhớ.</p>
        <div><button type="button" disabled={!!busy} className="notebook-button" onClick={()=>void run("lock",lockOwnerStepUp,"Đã khoá lại trên máy này.")}>Khoá lại</button></div>
      </> : <OwnerStepUp onDone={()=>{setMessage("Đã đăng nhập trên máy này.");reload();}} />}
    </div>

    <div className="grid gap-2">
      <h4 className="text-sm font-semibold">Dữ liệu và đồng ý</h4>
      {granted ? <>
        <p className="text-sm leading-6">Bạn đã đồng ý{consent?.grantedAt ? ` ngày ${dayFormat.format(new Date(consent.grantedAt))}` : ""}. Tắt lúc nào cũng được.</p>
        <details className="text-sm"><summary className="min-h-11 cursor-pointer content-center">Xem lại điều đã đồng ý</summary>{notice}</details>
        <div><button type="button" disabled={!!busy} className="notebook-button" onClick={()=>void switchOff()}>{busy==="off" ? "Đang tắt…" : "Tắt Bài Nói"}</button></div>
      </> : <>
        {consent?.changed && <p className="text-sm leading-6">Nội dung dưới đây đã thay đổi từ lần bạn đồng ý. Đọc lại và đồng ý để bật lại.</p>}
        {consent?.endedBy==="eligibility" && <p className="text-sm leading-6">Bài Nói đã tự tắt vì email, vai trò hoặc người giám hộ của hồ sơ thay đổi.</p>}
        {notice}
        <label className="flex min-h-11 items-start gap-3 text-sm leading-6">
          <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={agreed} disabled={!!busy || !signedIn} onChange={event=>setAgreed(event.target.checked)} />
          <span>Tôi đã đọc và đồng ý với các điều trên.</span>
        </label>
        {!signedIn && <p className="text-sm text-muted">Đăng nhập trình duyệt này ở trên trước, rồi mới bật được.</p>}
        <div><button type="button" disabled={!!busy || !agreed || !signedIn} className={buttonClass("primary","lh-cta")} onClick={()=>void switchOn()}>
          {busy==="on" ? "Đang bật…" : "Bật Bài Nói"}</button></div>
      </>}
    </div>

    {audio && granted && <div className="grid gap-2 border-t border-line pt-3">
      <h4 className="text-sm font-semibold">Nhận xét phát âm (thử nghiệm)</h4>
      {audio.granted ? <>
        <p className="text-sm leading-6">Đang bật{audio.grantedAt ? ` từ ngày ${dayFormat.format(new Date(audio.grantedAt))}` : ""}. Sau mỗi cuộc gọi, đoạn ghi chỉ được gửi khi bạn bấm và xác nhận.</p>
        <details className="text-sm"><summary className="min-h-11 cursor-pointer content-center">Xem lại điều đã đồng ý</summary>{audioNotice}</details>
        <div><button type="button" disabled={!!busy} className="notebook-button" onClick={()=>void audioOff()}>{busy==="audio-off" ? "Đang tắt…" : "Tắt nhận xét phát âm"}</button></div>
      </> : <>
        {audio.changed && <p className="text-sm leading-6">Bài Nói hoặc nội dung dưới đây đã thay đổi từ lần bạn đồng ý. Đọc lại và đồng ý để bật lại.</p>}
        {audioNotice}
        <label className="flex min-h-11 items-start gap-3 text-sm leading-6">
          <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={audioAgreed} disabled={!!busy || !signedIn} onChange={event=>setAudioAgreed(event.target.checked)} />
          <span>Tôi đã đọc và đồng ý cho nhận xét phát âm thử nghiệm.</span>
        </label>
        <div><button type="button" disabled={!!busy || !audioAgreed || !signedIn} className="notebook-button" onClick={()=>void audioOn()}>
          {busy==="audio-on" ? "Đang bật…" : "Bật nhận xét phát âm"}</button></div>
      </>}
    </div>}

    {state.enrolled && signedIn && <div className="grid gap-2 border-t border-line pt-3">
      <p className="text-sm leading-6">Đăng xuất Bài Nói trên mọi máy, kể cả máy này; cuộc gọi đang mở sẽ kết thúc. Sau đó mỗi máy cần mã email lại. Đồng ý vẫn giữ nguyên.</p>
      <div><button type="button" disabled={!!busy} className="notebook-button" onClick={()=>void run("everywhere",()=>signOutOwnerEverywhere(state),"Đã đăng xuất trên mọi máy.")}>
        {busy==="everywhere" ? "Đang đăng xuất…" : "Đăng xuất trên mọi máy"}</button></div>
    </div>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-brick">{error}</p>}
  </section>;
}
