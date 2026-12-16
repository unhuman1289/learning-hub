"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiJson } from "../api";
import { fieldClass, labelClass } from "../paper-dialog";
import { paperAction, PaperSummary } from "../paper-bits";
import { NotebookSettings } from "./settings";
import type { ShelfSubject } from "../use-shelf";

export function NotebookMemory({ subject, viewer, allowNote, onClose, settings, saveProfile }: {
  subject:ShelfSubject; viewer:string; allowNote:boolean; onClose:()=>void; settings:ReactNode;
  saveProfile?:(revision:number,goal:string)=>Promise<ShelfSubject>;
}) {
  const [base,setBase]=useState({revision:subject.revision,goal:subject.goal});
  const [draft,setDraft]=useState(subject.goal);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [weekly,setWeekly]=useState<{weekly:string|null;approach:string|null}|null>(null);
  const [legacy,setLegacy]=useState<string|null>(null);
  const pending=useRef(false);
  const route="/api/subjects/"+subject.id+"/memory";
  useEffect(()=>{
    if (!allowNote) return;
    const controller=new AbortController();
    apiJson<{weekly:string|null;approach:string|null}>(route+"?weekly=1",{headers:{"X-LH-Profile":viewer},signal:controller.signal})
      .then(result=>{ if (!controller.signal.aborted) setWeekly(result); })
      .catch(()=>{});
    return ()=>controller.abort();
  },[route,viewer,allowNote]);

  async function save() {
    if (!saveProfile || pending.current || draft===base.goal) return;
    pending.current=true;
    setBusy(true);setError("");setSaved(false);
    try {
      const confirmed=await saveProfile(base.revision,draft);
      setBase({revision:confirmed.revision,goal:confirmed.goal});
      setDraft(confirmed.goal);
      setSaved(true);
    } catch (failure) { setError((failure as Error).message); }
    finally { pending.current=false;setBusy(false); }
  }
  async function readLegacy() {
    try {
      const result=await apiJson<{body:string}>(route,{headers:{"X-LH-Profile":viewer}});
      setLegacy(result.body || "Chưa có ghi nhớ cũ.");
    } catch (failure) {setLegacy((failure as Error).message);}
  }
  return <NotebookSettings title={subject.title} heading="Hồ sơ học" closeLabel="Đóng Hồ sơ học" onClose={onClose}>
    <p className="mt-4 text-sm text-muted">Learn dùng phần này khi soạn bài mới và điều chỉnh giáo án. Đừng nhập thông tin riêng tư.</p>
    {subject.status==="setup" && <p className="mt-3 text-sm text-muted">Learn đang chuẩn bị hồ sơ từ yêu cầu mở sổ.</p>}
    {saveProfile ? <form className="mt-4 grid gap-3" onSubmit={event=>{event.preventDefault();void save();}}>
      <label className={labelClass}>Cách học trong sổ
        <textarea className={fieldClass} value={draft} maxLength={2000} rows={7} disabled={busy}
          onChange={event=>{setDraft(event.target.value);setSaved(false);}}
          placeholder="Ví dụ: Đọc được ở mức B1; muốn luyện nghe ngày giờ trong hội thoại." />
      </label>
      {weekly?.weekly && <p className="text-sm text-muted">{weekly.weekly} {weekly.approach}</p>}
      {error && <p role="alert" className="text-sm">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        {saved && <p role="status" className="text-sm">Đã lưu.</p>}
        <button type="submit" className={paperAction} disabled={busy||draft===base.goal}>{busy?"Đang lưu…":"Lưu"}</button>
      </div>
    </form> : <p className="mt-3 whitespace-pre-wrap">{subject.goal||"Chưa có nội dung."}</p>}
    {allowNote && <details className="mt-5" onToggle={event=>{if(event.currentTarget.open && legacy===null) void readLegacy();}}>
      <PaperSummary>Ghi nhớ riêng đã lưu trước đây</PaperSummary>
      <p className="mt-2 whitespace-pre-wrap text-sm text-muted">{legacy??"Đang mở…"}</p>
      <p className="mt-2 text-sm text-muted">Không dùng phần ghi nhớ riêng để soạn bài.</p>
    </details>}
    <div className="mt-5 border-t border-rule pt-3">{settings}</div>
  </NotebookSettings>;
}
