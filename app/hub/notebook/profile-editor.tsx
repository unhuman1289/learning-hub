"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { apiJson } from "../api";
import { fieldClass, labelClass } from "../paper-dialog";
import { paperAction } from "../paper-bits";
import type { SharedProfileProgress } from "../../../lib/subjects/shared-profile-progress";
import type { ShelfSubject } from "../use-shelf";

export function NotebookProfileEditor({ subject, viewer, learner, showWeekly, saveProfile, refreshProfile }: {
  subject:ShelfSubject; viewer:string; learner:string|null; showWeekly:boolean;
  refreshProfile:()=>Promise<ShelfSubject|undefined>;
  saveProfile?:(revision:number,goal:string)=>Promise<ShelfSubject>;
}) {
  const fieldId=useId();
  const summaryId=fieldId+'-auto';
  const [base,setBase]=useState({revision:subject.revision,goal:subject.goal});
  const [draft,setDraft]=useState(subject.goal);
  const [error,setError]=useState("");
  const [saved,setSaved]=useState(false);
  const [busy,setBusy]=useState(false);
  const [latest,setLatest]=useState<ShelfSubject|null>(null);
  const stale=subject.revision > base.revision;
  const subjectRef=useRef(subject);
  useLayoutEffect(()=>{subjectRef.current=subject;},[subject]);
  const [weekly,setWeekly]=useState<{weekly:string|null;approach:string|null}|null>(null);
  const pending=useRef(false);
  const route="/api/subjects/"+subject.id+"/memory";
  useEffect(()=>{
    if (!showWeekly) return;
    const controller=new AbortController();
    apiJson<{weekly:string|null;approach:string|null}>(route+"?weekly=1",{headers:{"X-LH-Profile":viewer},signal:controller.signal})
      .then(result=>{ if (!controller.signal.aborted) setWeekly(result); })
      .catch(()=>{});
    return ()=>controller.abort();
  },[route,viewer,showWeekly]);

  const progressKey=JSON.stringify([subject.id,viewer,learner]);
  const [lastProgress,setLastProgress]=useState<{key:string;recent:SharedProfileProgress|null}|null>(null);
  useEffect(()=>{
    if(subject.status!=="active")return;
    let request:AbortController|undefined;
    const scope=new URLSearchParams({view:"profile-progress"});
    if(learner)scope.set("learner",learner);
    const refresh=()=>{
      request?.abort();
      const controller=request=new AbortController();
      // Revalidate the live scope rather than retain stale results after
      // returning to a tab with a changed identity or a late dispute.
      setLastProgress(current=>current?.key===progressKey?null:current);
      apiJson<{recent:SharedProfileProgress|null}>("/api/subjects/"+subject.id+"?"+scope,
        {headers:{"X-LH-Profile":viewer},signal:controller.signal})
        .then(({recent})=>{if(!controller.signal.aborted)setLastProgress({key:progressKey,recent});})
        .catch(()=>{});
    };
    refresh();
    if(typeof window!=="undefined")window.addEventListener("focus",refresh);
    return ()=>{
      request?.abort();
      if(typeof window!=="undefined")window.removeEventListener("focus",refresh);
    };
  },[subject.id,subject.status,subject.revision,viewer,learner,progressKey]);
  const recent=subject.status==="active"&&lastProgress?.key===progressKey?lastProgress.recent:null;
  const progressSection=recent?<div id={summaryId} className="space-y-1 border-t border-rule px-3 py-2 text-sm text-muted">
    <p className="font-semibold">Đánh giá tự động <span className="font-normal">· chỉ đọc{recent.recorded?' · đã ghi lại':''}</span></p>
    <p>
      Tuần trước: {recent.attempts} câu tự làm · {recent.correct} đúng · {recent.partial} đúng một phần · {recent.incorrect} chưa đúng
    </p>
  </div>:null;

  async function save() {
    if (!saveProfile || pending.current || stale || latest || draft===base.goal) return;
    pending.current=true;
    setBusy(true);setError("");setSaved(false);
    try {
      const confirmed=await saveProfile(base.revision,draft);
      const current=subjectRef.current;
      if (confirmed.revision !== base.revision + 1 || current.revision > confirmed.revision) {
        setLatest(current.revision > confirmed.revision ? current : confirmed);
        return;
      }
      setBase({revision:confirmed.revision,goal:confirmed.goal});
      setDraft(confirmed.goal);
      setSaved(true);
    } catch (failure) {
      setError((failure as Error).message);
      const refreshed=await refreshProfile().catch(()=>undefined);
      if (refreshed && refreshed.revision > base.revision) setLatest(refreshed);
    }
    finally { pending.current=false;setBusy(false); }
  }
  return <>
    <p className="mt-4 text-sm text-muted">Learn dùng phần này khi soạn bài mới và điều chỉnh giáo án. Đừng nhập thông tin riêng tư.</p>
    {subject.status==="setup" && <p className="mt-3 text-sm text-muted">Learn đang chuẩn bị hồ sơ từ yêu cầu mở sổ.</p>}
    {saveProfile ? <form className="mt-4 grid gap-3" onSubmit={event=>{event.preventDefault();void save();}}>
      <div className="grid gap-1">
        <label className={labelClass} htmlFor={fieldId}>Cách học trong sổ</label>
        <div data-profile-field className={"rounded-md border border-rule bg-paper focus-within:ring-2 focus-within:ring-accent/30"}>
          <textarea id={fieldId} aria-describedby={recent?summaryId:undefined}
            className={fieldClass+" !m-0 !border-0 !bg-transparent !shadow-none !ring-0 focus-visible:!ring-0"}
            value={draft} maxLength={2000} rows={7} disabled={busy}
            onChange={event=>{setDraft(event.target.value);setSaved(false);}}
            placeholder="Ví dụ: Đọc được ở mức B1; muốn luyện nghe ngày giờ trong hội thoại." />
          {progressSection}
        </div>
      </div>
      {!recent && weekly?.weekly && <p className="text-sm text-muted">{weekly.weekly} {weekly.approach}</p>}
      {(stale || latest) && <div role="alert" className="text-sm">
        <p>Sổ đã thay đổi ở nơi khác. Nội dung bạn đang gõ vẫn còn.</p>
        <p className="mt-1 whitespace-pre-wrap">Bản đang lưu: {(latest && latest.revision > subject.revision ? latest : subject).goal || "Chưa có nội dung."}</p>
        <button type="button" className={paperAction} onClick={()=>{
          const reviewed=latest && latest.revision > subject.revision ? latest : subject;
          setBase({revision:reviewed.revision,goal:reviewed.goal});
          setLatest(null);
          setError("");
        }}>Giữ bản đang gõ</button>
      </div>}
      {error && !stale && !latest && <p role="alert" className="text-sm">{error}</p>}
      <div className="flex items-center justify-end gap-3">
        {saved && <p role="status" className="text-sm">Đã lưu.</p>}
        <button type="submit" className={paperAction} disabled={busy||stale||!!latest||draft===base.goal}>{busy?"Đang lưu…":"Lưu"}</button>
      </div>
    </form> : <div data-profile-field className="mt-3 rounded-md border border-rule bg-paper"><p className="whitespace-pre-wrap px-3 py-2">{subject.goal||"Chưa có nội dung."}</p>{progressSection}</div>}
  </>;
}
