"use client";

import { useCallback, useEffect, useState } from "react";
import { buttonClass } from "./ui";
import { lockOwnerStepUp, OwnerStepUp, readOwnerState, signOutOwnerEverywhere, type OwnerState } from "./speaking-owner-step-up";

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
    Xác minh bài Nói{state.remembered ? " · đã đăng nhập trên máy này" : ""}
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
      setError("Chưa đăng xuất được. Hãy thử lại.");
    } finally {setBusy(false);}
  }
  async function everywhere() {
    if (busy || !state) return;
    setBusy(true);
    setError("");
    try {
      // Shown as signed out only after the server has ended the enrollment, every sign-in and every permit.
      await signOutOwnerEverywhere(state);
      setVerified(false);
      reload();
    } catch (cause) {
      setError((cause as Error).message || "Chưa đăng xuất được. Hãy thử lại.");
    } finally {setBusy(false);}
  }
  if (state===undefined) return <p role="status">Đang tải…</p>;
  if (state===null) return <p>{error || "Bài Nói chưa mở cho hồ sơ này."}</p>;
  return <div className="space-y-3 text-ink">
    {state.remembered ? <>
      <p role="status" className="leading-6">
        Đã đăng nhập bài Nói trên máy này, không cần mã lại. Tự gia hạn mỗi lần dùng{state.rememberedUntil ? `; nếu bỏ không, đến ${dayFormat.format(new Date(state.rememberedUntil))}` : ""}.
        Mic chỉ bật sau khi bạn đồng ý và bấm “Bắt đầu gọi”.
      </p>
      <button type="button" disabled={busy} className={buttonClass("secondary","lh-cta")} onClick={()=>void forget()}>
        {busy ? "Đang đăng xuất…" : "Đăng xuất trên máy này"}
      </button>
    </> : verified ? <>
      <p role="status" className="leading-6">Đã xác minh trên trình duyệt này trong 15 phút. Thiết bị này không được ghi nhớ.</p>
      <button type="button" disabled={busy} className="lh-text-button min-h-11" onClick={()=>void forget()}>Khóa lại</button>
    </> : <OwnerStepUp onDone={done} />}
    <p className="text-sm leading-6 text-muted">Chỉ đăng nhập trên máy riêng. Mỗi trình duyệt mới cần đăng nhập một lần bằng mã email (chỉ gửi khi bạn bấm); sau đó không cần mã cho từng cuộc gọi. Máy này đăng xuất khi bỏ không 180 ngày, khi xoá dữ liệu trang hoặc đổi hồ sơ. Đổi email, vai trò hay người giám hộ đăng xuất mọi máy.</p>
    {state.enrolled && (state.steppedUp || state.remembered || verified) && <div className="space-y-2 border-t border-rule pt-3">
      <p className="text-sm leading-6">Đăng xuất bài Nói trên mọi máy, kể cả máy này; cuộc gọi đang mở sẽ kết thúc. Sau đó mỗi máy cần mã email lại.</p>
      <button type="button" disabled={busy} className="lh-text-button min-h-11" onClick={()=>void everywhere()}>Đăng xuất trên mọi máy</button>
    </div>}
    {error && <p role="alert" className="text-brick">{error}</p>}
  </div>;
}
