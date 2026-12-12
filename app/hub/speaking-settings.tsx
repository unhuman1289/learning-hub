"use client";

import { useEffect, useRef, useState } from "react";
import { apiJson } from "./api";
import { SpeakingDeclarationSettings } from "./speaking-declaration-settings";
import { SPEAKING_SETUP_CHANGED } from "../../lib/speaking/contracts";
import { profileNoticeHash, profileSpeakingNotice } from "../../lib/speaking/profile-notice";

const url="/api/speaking/owner";
type ProfileState = {
  scope:string; revision:number; recipient:string|null;
  blockedActivation?:string; verified:boolean; granted:boolean; canWithdraw:boolean; canRevoke:boolean; available:boolean; codePending:boolean;
};
type State=ProfileState|{blocked:string;reselect?:boolean};

async function readSettings(signal:AbortSignal) {
  const response=await fetch(url,{cache:"no-store",signal});
  if (response.status===404) return null;
  if (!response.ok) throw new Error("Chưa đọc được cài đặt Bài Nói.");
  return await response.json() as State;
}

export function SpeakingSettings({ownProfile,ownName,focus=false}:{ownProfile:string;ownName:string;focus?:boolean}) {
  const [state,setState]=useState<State|null>();
  const [problem,setProblem]=useState("");
  const heading=useRef<HTMLHeadingElement>(null);
  const [reload,setReload]=useState(0);
  async function reselect() {
    try {
      await apiJson("/api/profiles",{method:"POST",json:{action:"select",id:ownProfile}});
      setReload(value=>value+1);
    } catch (cause) {
      setProblem((cause as Error).message);
    }
  }
  useEffect(()=>{
    const controller=new AbortController();
    readSettings(controller.signal).then(result=>{
      if (!controller.signal.aborted) setState(result);
    }).catch(()=>{
      if (!controller.signal.aborted) setProblem("Chưa đọc được cài đặt Bài Nói.");
    });
    return ()=>controller.abort();
  },[ownProfile,reload]);
  useEffect(()=>{
    if (focus && state) {
      heading.current?.scrollIntoView({block:"start"});
      heading.current?.focus();
    }
  },[focus,state]);
  if (problem) return <p role="alert">{problem}</p>;
  if (state===undefined) return <p role="status">Đang tải Bài Nói…</p>;
  if (!state) return <SpeakingDeclarationSettings key={ownProfile} ownProfile={ownProfile} ownName={ownName} />;
  return <section className="lh-speaking-result-part" aria-labelledby="speaking-settings-heading">
    <h3 id="speaking-settings-heading" tabIndex={-1} ref={heading}>Bài Nói</h3>
    {"blocked" in state ? state.reselect ? <div>
      <p>Chọn lại hồ sơ để tiếp tục thiết lập Bài Nói.</p>
      <button type="button" className="notebook-button" onClick={()=>void reselect()}>Chọn lại hồ sơ</button>
    </div> : <p>{state.blocked} Mật khẩu chung chỉ mở cửa vào nhà.</p>
      : <ProfileSpeakingSetup key={ownProfile} initial={state} />}
  </section>;
}

function ProfileSpeakingSetup({initial}:{initial:ProfileState}) {
  const [state,setState]=useState(initial);
  const [blocked,setBlocked]=useState("");
  const [accepted,setAccepted]=useState(false);
  const [code,setCode]=useState("");
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);

  async function act(action:"send"|"verify"|"consent"|"withdraw"|"revoke") {
    if (flight.current) return;
    const controller=new AbortController();
    flight.current=controller;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await apiJson(url,{method:"POST",signal:controller.signal,json:{action,scope:state.scope,revision:state.revision,
        ...(action==="verify" && {code}),...(action==="consent" && {hash:await profileNoticeHash()})}});
      if (controller.signal.aborted) return;
      window.dispatchEvent(new CustomEvent(SPEAKING_SETUP_CHANGED));
      const updated=await readSettings(controller.signal);
      if (!updated || "blocked" in updated) {
        setBlocked(updated?.blocked ?? "Bài Nói đang tạm tắt.");
        if (action==="revoke") setMessage("Đã thu hồi xác minh email.");
        return;
      }
      setState(updated);
      setCode("");
      setAccepted(false);
      if (action==="send") setMessage("Đã gửi mã.");
      if (action==="withdraw") setMessage("Đã tắt Bài Nói.");
      if (action==="revoke") setMessage("Đã thu hồi xác minh email.");
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      flight.current=null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  if (blocked) return <div><p>{blocked}</p>{message && <p role="status">{message}</p>}</div>;
  return <div className="grid gap-3">
    {state.recipient ? <p>{state.verified ? "Email đã xác minh" : "Email dùng để xác minh"} · {state.recipient}</p>
      : !state.blockedActivation && state.available && <p>Dùng mã gửi đến email đã liên kết để đăng nhập Bài Nói trên trình duyệt này.</p>}
    {state.blockedActivation ? <p>{state.blockedActivation}</p> : !state.available && <p>Bài Nói đang tạm tắt.</p>}
    {state.available && !state.verified && <form className="grid gap-2" onSubmit={event=>{event.preventDefault();void act("verify");}}>
      {state.codePending && <label>Mã xác minh
        <input className="notebook-input" autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6}
          value={code} disabled={busy} onChange={event=>setCode(event.target.value)} />
      </label>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="notebook-button" disabled={busy} onClick={()=>void act("send")}>{state.codePending ? "Gửi lại mã" : "Gửi mã qua email"}</button>
        {state.codePending && <button className="notebook-button" disabled={busy || !/^\d{6}$/.test(code)}>{state.recipient ? "Xác minh email" : "Đăng nhập Bài Nói"}</button>}
      </div>
    </form>}
    {state.available && state.verified && !state.granted && <>
      <p>Đọc thông báo để bật Bài Nói cho hồ sơ.</p>
      <ul className="lh-speaking-notice">{profileSpeakingNotice.map(line=><li key={line}>{line}</li>)}</ul>
      <label className="flex items-start gap-2"><input type="checkbox" checked={accepted} disabled={busy}
        onChange={event=>setAccepted(event.target.checked)} /> Tôi đã đọc và đồng ý.</label>
      <button type="button" className="notebook-button" disabled={busy || !accepted} onClick={()=>void act("consent")}>Bật Bài Nói</button>
    </>}
    {state.granted && <p>Bài Nói đang bật cho các sổ phù hợp của hồ sơ.</p>}
    <div className="flex flex-wrap gap-2">
      {state.canWithdraw && <button type="button" className="notebook-button" disabled={busy} onClick={()=>void act("withdraw")}>Tắt Bài Nói</button>}
      {(state.canRevoke) && <button type="button" className="notebook-button" disabled={busy} onClick={()=>void act("revoke")}>Thu hồi xác minh email</button>}
    </div>
    {busy && <p role="status">Đang cập nhật…</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
