"use client";

import { useState, type FormEvent } from "react";
import { apiJson } from "./api";
import { buttonClass } from "./ui";

const stepUpUrl="/api/speaking/owner";

/** Owner-only pilot: confirm the existing Hub account password before the mic can open on this browser. */
export function OwnerStepUp({onDone}:{onDone:()=>void}) {
  const [password,setPassword]=useState("");
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function submit(event:FormEvent) {
    event.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError("");
    try {
      await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"POST",json:{password}});
      setPassword("");
      onDone();
    } catch (cause) {setError((cause as Error).message);}
    finally {setBusy(false);}
  }
  return <form className="space-y-3" onSubmit={event=>void submit(event)}>
    <p className="leading-6">Bài Nói đang thử riêng cho hồ sơ này. Nhập mật khẩu tài khoản đăng nhập của bạn để mở trong 15 phút trên trình duyệt này.</p>
    <label className="block leading-6">Mật khẩu tài khoản
      <input type="password" autoComplete="current-password" required maxLength={128} value={password}
        className="mt-1 block min-h-11 w-full rounded border border-rule bg-paper px-3"
        onChange={event=>setPassword(event.target.value)} />
    </label>
    <button type="submit" disabled={busy || !password} className={buttonClass("primary","lh-cta")}>{busy ? "Đang xác minh…" : "Xác minh"}</button>
    {error && <p role="alert" className="text-brick">{error}</p>}
  </form>;
}

/** Ends the step-up early, for example before handing the device to someone else. */
export async function lockOwnerStepUp() {
  await apiJson<{steppedUp:boolean}>(stepUpUrl,{method:"DELETE"});
}
