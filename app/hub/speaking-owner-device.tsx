"use client";

import { useCallback, useEffect, useState } from "react";
import { buttonClass } from "./ui";
import { lockOwnerStepUp, OwnerStepUp, readOwnerState, type OwnerState } from "./speaking-owner-step-up";

const dayFormat=new Intl.DateTimeFormat("vi-VN",{timeZone:"Europe/Berlin",day:"2-digit",month:"2-digit",year:"numeric"});

/**
 * Profile menu entry "Xác minh bài Nói". The server decides who sees it: every profile except the pilot owner gets
 * 404 and the entry stays hidden.
 */
export function OwnerSpeakingMenuEntry({onOpen}:{onOpen:()=>void}) {
  const [state,setState]=useState<OwnerState|null>(null);
  useEffect(()=>{
    const request=new AbortController();
    readOwnerState(request.signal).then(value=>{ if (!request.signal.aborted) setState(value); }).catch(()=>{});
    return ()=>request.abort();
  },[]);
  if (!state) return null;
  return <button type="button" className="mt-2 block min-h-11 text-left text-sm text-accent underline" onClick={onOpen}>
    Xác minh bài Nói{state.remembered ? " · thiết bị đã ghi nhớ" : ""}
  </button>;
}

/** Status, verification with the optional "Ghi nhớ thiết bị này", and "Quên thiết bị", for the pilot owner only. */
export function OwnerSpeakingVerification() {
  const [state,setState]=useState<OwnerState|null|undefined>(undefined);
  const [verified,setVerified]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [version,setVersion]=useState(0);
  useEffect(()=>{
    const request=new AbortController();
    readOwnerState(request.signal)
      .then(value=>{ if (!request.signal.aborted) {setState(value);setError("");} })
      .catch((cause:Error)=>{
        if (request.signal.aborted) return;
        setState(current=>current===undefined ? null : current);
        setError(cause.message);
      });
    return ()=>request.abort();
  },[version]);
  const reload=useCallback(()=>setVersion(value=>value+1),[]);
  const done=useCallback(()=>{setVerified(true);reload();},[reload]);
  async function forget() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      // Shown as forgotten only after the server has ended the grant and the permit.
      await lockOwnerStepUp();
      setVerified(false);
      reload();
    } catch {
      setError("Chưa quên được thiết bị. Hãy thử lại.");
    } finally {setBusy(false);}
  }
  if (state===undefined) return <p role="status">Đang tải…</p>;
  if (state===null) return <p>{error || "Bài Nói chưa mở cho hồ sơ này."}</p>;
  return <div className="space-y-3 text-ink">
    {state.remembered ? <>
      <p role="status" className="leading-6">
        Thiết bị này đã được ghi nhớ{state.rememberedUntil ? ` đến ${dayFormat.format(new Date(state.rememberedUntil))}` : ""}.
        Bài Nói mở bước đồng ý mà không cần mã mới; mic chỉ bật sau khi bạn đồng ý và bấm “Bắt đầu gọi”.
      </p>
      <button type="button" disabled={busy} className={buttonClass("secondary","lh-cta")} onClick={()=>void forget()}>
        {busy ? "Đang quên…" : "Quên thiết bị"}
      </button>
    </> : verified ? <>
      <p role="status" className="leading-6">Đã xác minh trên trình duyệt này trong 15 phút. Thiết bị này không được ghi nhớ.</p>
      <button type="button" disabled={busy} className="lh-text-button min-h-11" onClick={()=>void forget()}>Khóa lại</button>
    </> : <OwnerStepUp onDone={done} />}
    <p className="text-sm leading-6 text-muted">Trên máy dùng chung, đừng ghi nhớ thiết bị. Xoá dữ liệu trang, sau 30 ngày, đổi email hoặc vai trò, hay đổi hồ sơ trên trình duyệt này thì cần xác minh lại bằng mã email.</p>
    {error && <p role="alert" className="text-brick">{error}</p>}
  </div>;
}
