"use client";

import {useEffect,useState} from "react";
import {OPEN_SPEAKING_SETTINGS,SPEAKING_SETUP_CHANGED} from "../../lib/speaking/contracts";
import {buttonClass} from "./ui";
import {apiJson} from "./api";

type Form={available:true;verify:true}|{available:true;title:string;enabled:boolean;revision:string};

/** This control appears only for the specifically nominated adult. */
export function LocalFractionConsent({owner}:{owner:string}) {
  const [form,setForm]=useState<Form>();
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState("");
  const endpoint="/api/learners/me/local-fraction-consent";
  useEffect(()=>{
    const controller=new AbortController();
    const load=()=>void apiJson<Form>(endpoint,{headers:{"X-LH-Profile":owner},signal:controller.signal})
      .then(value=>{if (!controller.signal.aborted) setForm(value);})
      .catch(()=>{if (!controller.signal.aborted) setForm(undefined);});
    load();
    window.addEventListener(SPEAKING_SETUP_CHANGED,load);
    return ()=>{controller.abort();window.removeEventListener(SPEAKING_SETUP_CHANGED,load);};
  },[owner]);
  if (!form) return null;
  if ("verify" in form) return <section className="mt-4 border-t border-rule pt-3">
    <h3 className="font-semibold">Quyền ôn phân số</h3>
    <p className="text-sm">Xác minh phiên cá nhân trước. Không cần bật cuộc gọi.</p>
    <button type="button" className={buttonClass("secondary")} onClick={()=>window.dispatchEvent(new CustomEvent(OPEN_SPEAKING_SETTINGS))}>Đến chỗ xác minh</button>
  </section>;
  return <section className="mt-4 grid gap-2 border-t border-rule pt-3">
    <h3 className="font-semibold">Ôn phân số · {form.title}</h3>
    <p className="text-sm">Chỉ dùng lỗi đã chấm trong sổ này để chọn câu mới. Câu chấm ngay trên máy, không gửi đáp án, không đổi điểm hay quyền xem sổ.</p>
    <button type="button" disabled={busy} className={buttonClass("secondary")} onClick={()=>{
      if (busy) return;
      setBusy(true);setNote("");
      void apiJson<Form>(endpoint,{method:"PATCH",headers:{"X-LH-Profile":owner},json:{enabled:!form.enabled,revision:form.revision}})
        .then(value=>{setForm(value);setNote("Đã lưu.");})
        .catch((cause:Error)=>setNote(cause.message))
        .finally(()=>setBusy(false));
    }}>{form.enabled ? "Tắt ôn phân số cho sổ này" : "Cho phép ôn phân số trong sổ này"}</button>
    <p role="status">{note}</p>
  </section>;
}
