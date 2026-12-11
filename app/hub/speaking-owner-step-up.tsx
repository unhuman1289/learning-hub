"use client";

import { useEffect, useState, type FormEvent } from "react";
import { apiJson } from "./api";
import { buttonClass } from "./ui";

const stepUpUrl="/api/speaking/owner";

export type OwnerState={codePending:boolean;remembered:boolean;rememberedUntil:number|null;enrolled?:boolean;steppedUp?:boolean;
  /** Masked form of the exact recipient the server would mail, e.g. "a•••@u•••.de". Never the full address. */
  recipient?:string|null};

/**
 * Owner-only pilot: a one-time code e-mailed to the account's verified address opens the mic step on this browser.
 * With resume, a browser the owner chose to remember renews the short permit by itself. That only shows the consent
 * step again; the mic still waits for consent and "Bắt đầu gọi".
 */
export function OwnerStepUp({onDone,resume=false}:{onDone:(remembered:boolean)=>void;resume?:boolean}) {
  const [code,setCode]=useState("");
  const [sent,setSent]=useState(false);
  const [remember,setRemember]=useState(false);
  const [busy,setBusy]=useState<"send"|"verify"|"resume"|null>(null);
  const [error,setError]=useState("");
  const [recipient,setRecipient]=useState<string|null>(null);
  // Returning from the mail app can reload the tab (iOS Safari). A code this browser already asked for stays usable,
  // so show the field again rather than a fresh "send" that the one-minute hold would refuse.
  useEffect(()=>{
    const request=new AbortController();
    apiJson<OwnerState>(stepUpUrl,{signal:request.signal})
      .then(async state=>{
        if (request.signal.aborted) return;
        if (state.codePending) setSent(true);
        if (state.recipient) setRecipient(state.recipient);
        if (!resume || !state.remembered) return;
        setBusy("resume");
        try {
          await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"POST",json:{action:"resume"},signal:request.signal});
          if (!request.signal.aborted) onDone(true);
        } catch (cause) {
          if (!request.signal.aborted) setError((cause as Error).message);
        } finally {
          if (!request.signal.aborted) setBusy(null);
        }
      })
      .catch(()=>{});
    return ()=>request.abort();
  },[resume,onDone]);
  async function send() {
    if (busy) return;
    setBusy("send");
    setError("");
    try {
      await apiJson<{sent:boolean}>(stepUpUrl,{method:"POST",json:{action:"send"}});
      setCode("");
      setSent(true);
    } catch (cause) {setError((cause as Error).message);}
    finally {setBusy(null);}
  }
  async function verify(event:FormEvent) {
    event.preventDefault();
    if (busy || !/^\d{6}$/.test(code)) return;
    setBusy("verify");
    setError("");
    try {
      await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"POST",json:{action:"verify",code,remember}});
      setCode("");
      onDone(remember);
    } catch (cause) {setError((cause as Error).message);}
    finally {setBusy(null);}
  }
  if (busy==="resume") return <p role="status" className="leading-6">Đang mở bằng đăng nhập trên máy này…</p>;
  return <div className="space-y-3">
    <p className="leading-6">Bài Nói đang thử riêng cho hồ sơ này. Trình duyệt này chưa đăng nhập: cần một mã email, chỉ gửi khi bạn bấm “Gửi mã tới email”. Trên máy riêng, tick “Ghi nhớ thiết bị này” để không phải nhập mã lại, kể cả cho từng cuộc gọi.</p>
    {recipient && <p className="text-sm leading-6">Mã gửi tới <span translate="no">{recipient}</span></p>}
    {sent && <form className="space-y-3" onSubmit={event=>void verify(event)}>
      <p role="status" className="leading-6">Đã gửi mã{recipient ? <> tới <span translate="no">{recipient}</span></> : null}. Mã dùng được trong 10 phút.</p>
      <label className="block leading-6">Mã trong email
        <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code}
          className="mt-1 block min-h-11 w-full rounded border border-rule bg-paper px-3"
          onChange={event=>setCode(event.target.value.replace(/\D/g,"").slice(0,6))} />
      </label>
      <label className="flex min-h-11 items-start gap-3 leading-6">
        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={remember} onChange={event=>setRemember(event.target.checked)} />
        <span>Ghi nhớ thiết bị này (giữ đăng nhập, không cần mã lại trên máy này). Chỉ máy riêng, không chọn trên máy dùng chung. Đổi hồ sơ sẽ đăng xuất.</span>
      </label>
      <button type="submit" disabled={!!busy || code.length!==6} className={buttonClass("primary","lh-cta")}>{busy==="verify" ? "Đang xác minh…" : "Xác minh"}</button>
    </form>}
    <button type="button" disabled={!!busy} className={sent ? "lh-text-button min-h-11" : buttonClass("primary","lh-cta")}
      onClick={()=>void send()}>{busy==="send" ? "Đang gửi…" : sent ? "Gửi mã mới" : "Gửi mã tới email"}</button>
    {error && <p role="alert" className="text-brick">{error}</p>}
  </div>;
}

/** Ends the step-up early and forgets this browser, for example before handing the device to someone else. */
export async function lockOwnerStepUp() {
  await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"DELETE"});
}

/**
 * "Đăng xuất bài Nói trên mọi máy": ends the enrollment, every signed-in browser (this one included) and every permit.
 * The server needs this browser's own permit; a signed-in browser renews it first, otherwise the owner verifies first.
 */
export async function signOutOwnerEverywhere(state:OwnerState) {
  if (!state.steppedUp) {
    if (!state.remembered) throw new Error("Hãy xác minh trên trình duyệt này trước khi đăng xuất trên mọi máy.");
    await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"POST",json:{action:"resume"}});
  }
  await apiJson<{enrolled:boolean}>(stepUpUrl,{method:"POST",json:{action:"sign-out-everywhere"}});
}

/** Server-authorized: the owner state for the current profile, or null when this profile is not the pilot owner. */
export async function readOwnerState(signal?:AbortSignal) {
  const response=await fetch(stepUpUrl,{cache:"no-store",signal});
  if (response.status===404) return null;
  if (!response.ok) throw new Error("Chưa đọc được trạng thái bài Nói.");
  return await response.json() as OwnerState;
}
