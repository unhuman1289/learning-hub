"use client";

import { useEffect, useState, type FormEvent } from "react";
import { apiJson } from "./api";
import { buttonClass } from "./ui";

const stepUpUrl="/api/speaking/owner";

/** Owner-only pilot: a one-time code e-mailed to the account's verified address opens the mic step on this browser. */
export function OwnerStepUp({onDone}:{onDone:()=>void}) {
  const [code,setCode]=useState("");
  const [sent,setSent]=useState(false);
  const [busy,setBusy]=useState<"send"|"verify"|null>(null);
  const [error,setError]=useState("");
  // Returning from the mail app can reload the tab (iOS Safari). A code this browser already asked for stays usable,
  // so show the field again rather than a fresh "send" that the one-minute hold would refuse.
  useEffect(()=>{
    const request=new AbortController();
    apiJson<{codePending:boolean}>(stepUpUrl,{signal:request.signal})
      .then(state=>{ if (!request.signal.aborted && state.codePending) setSent(true); })
      .catch(()=>{});
    return ()=>request.abort();
  },[]);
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
      await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"POST",json:{action:"verify",code}});
      setCode("");
      onDone();
    } catch (cause) {setError((cause as Error).message);}
    finally {setBusy(null);}
  }
  return <div className="space-y-3">
    <p className="leading-6">Bài Nói đang thử riêng cho hồ sơ này. Gửi một mã dùng một lần tới email đã xác minh của tài khoản, rồi nhập mã để mở trong 15 phút trên trình duyệt này.</p>
    {sent && <form className="space-y-3" onSubmit={event=>void verify(event)}>
      <p role="status" className="leading-6">Đã gửi mã. Mã dùng được trong 10 phút.</p>
      <label className="block leading-6">Mã trong email
        <input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code}
          className="mt-1 block min-h-11 w-full rounded border border-rule bg-paper px-3"
          onChange={event=>setCode(event.target.value.replace(/\D/g,"").slice(0,6))} />
      </label>
      <button type="submit" disabled={!!busy || code.length!==6} className={buttonClass("primary","lh-cta")}>{busy==="verify" ? "Đang xác minh…" : "Xác minh"}</button>
    </form>}
    <button type="button" disabled={!!busy} className={sent ? "lh-text-button min-h-11" : buttonClass("primary","lh-cta")}
      onClick={()=>void send()}>{busy==="send" ? "Đang gửi…" : sent ? "Gửi mã mới" : "Gửi mã tới email"}</button>
    {error && <p role="alert" className="text-brick">{error}</p>}
  </div>;
}

/** Ends the step-up early, for example before handing the device to someone else. */
export async function lockOwnerStepUp() {
  await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"DELETE"});
}
