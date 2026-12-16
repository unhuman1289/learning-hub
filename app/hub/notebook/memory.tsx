"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { apiJson } from "../api";
import { fieldClass, labelClass } from "../paper-dialog";
import { paperAction } from "../paper-bits";
import { NotebookSettings } from "./settings";

type Memory = { body:string; revision:number };
type Suggestion = {status:"ready"; note:string; evidenceKey:string}
  | {status:"unavailable"|"not_enough"|"already_saved"|"too_long"};
const reasons = {
  unavailable:"Sổ này chưa hỗ trợ gợi ý từ các bài đã làm.",
  not_enough:"Chưa đủ kết quả tự làm để gợi ý.",
  already_saved:"Kết quả này đã có trong ghi nhớ.",
  too_long:"Ghi nhớ đã gần đầy. Rút ngắn trước khi thêm kết quả.",
};

export function NotebookMemory({ id, viewer, title, allowNote, onClose, settings }: {
  id:string; viewer:string; title:string; allowNote:boolean; onClose:()=>void; settings:ReactNode;
}) {
  return <NotebookSettings title={title} heading="Hồ sơ học" closeLabel="Đóng Hồ sơ học" onClose={onClose}>
    {allowNote && <MemoryEditor id={id} viewer={viewer} />}
    <div className="mt-5 border-t border-rule pt-3">{settings}</div>
  </NotebookSettings>;
}

function MemoryEditor({ id, viewer }: { id:string; viewer:string }) {
  const [saved,setSaved] = useState<Memory|null>(null);
  const [draft,setDraft] = useState("");
  const [reading,reload] = useState(0);
  const [status,setStatus] = useState("");
  const [error,setError] = useState("");
  const [stale,setStale] = useState(false);
  const [busy,setBusy] = useState(false);
  const [suggestion,setSuggestion] = useState<Suggestion|null>(null);
  const saving = useRef(false);
  const route = "/api/subjects/" + id + "/memory";
  useEffect(() => {
    const read = new AbortController();
    apiJson<Memory>(route, { headers:{ "X-LH-Profile":viewer }, signal:read.signal }).then(value => {
      if (!read.signal.aborted) {
        setSaved(value);
        setDraft(value.body);
        setStale(false);
        setSuggestion(null);
      }
    }).catch((failure:Error) => { if (!read.signal.aborted) setError(failure.message); });
    return () => read.abort();
  }, [reading, route, viewer]);

  async function save() {
    if (!saved || saving.current || stale || draft === saved.body) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const current = await apiJson<Memory>(route, { method:"PATCH", headers:{"X-LH-Profile":viewer},
        json:{ body:draft, revision:saved.revision } });
      setSaved(current);
      setStatus("Đã lưu.");
    } catch (failure) {
      const problem = failure as Error & { code?:string };
      setStale(problem.code === "memory_stale");
      setError(problem.message);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  async function review(apply: boolean) {
    if (!saved || saving.current || stale || draft !== saved.body) return;
    if (apply && suggestion?.status !== "ready") return;
    saving.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const current = await apiJson<Memory|Suggestion>(route, { method:"POST", headers:{"X-LH-Profile":viewer},
        json:{ action:apply ? "apply" : "preview", revision:saved.revision,
          ...(apply && suggestion?.status === "ready" && {evidenceKey:suggestion.evidenceKey}) } });
      if ("body" in current) {
        setSaved(current);
        setDraft(current.body);
        setSuggestion(null);
        setStatus("Đã thêm kết quả vào ghi nhớ.");
      } else setSuggestion(current);
    } catch (failure) {
      const problem = failure as Error & { code?:string };
      setStale(problem.code === "memory_stale");
      setSuggestion(null);
      setError(problem.message);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <>
    <p className="mt-4 text-sm text-muted">Ghi những điều sổ này cần nhớ về cách học của bạn.</p>
    {!saved && !error && <p role="status" className="mt-3 text-sm">Đang mở Hồ sơ học…</p>}
    {saved && <form className="mt-4 grid gap-4" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className={labelClass}>Ghi nhớ
        <textarea className={fieldClass} value={draft} rows={8} maxLength={4000} disabled={busy}
          onChange={event => { setDraft(event.target.value); setStatus(""); setSuggestion(null); }}
          placeholder="Ví dụ: Đọc được văn bản B1, cần luyện thêm cách nghe ngày giờ." />
      </label>
      <div className="flex items-center justify-end gap-3">
        <p role="status" className="text-sm text-muted">{status}</p>
        <button type="submit" className={paperAction} disabled={busy || stale || draft === saved.body}>{busy ? "Đang lưu…" : "Lưu"}</button>
      </div>
    </form>}
    {saved && <section aria-label="Gợi ý từ bài đã làm" className="mt-5 space-y-2 border-t border-rule pt-3">
      <button className="lh-text-button" type="button" disabled={busy || stale || draft !== saved.body}
        onClick={() => void review(false)}>Xem gợi ý từ bài đã làm</button>
      {suggestion?.status === "ready" ? <div className="space-y-2">
        <p role="status" className="text-sm">{suggestion.note}</p>
        <button className={paperAction} type="button" disabled={busy || stale || draft !== saved.body}
          onClick={() => void review(true)}>Thêm vào ghi nhớ</button>
      </div> : suggestion ? <p role="status" className="text-sm">{reasons[suggestion.status]}</p> : null}
    </section>}
    {error && <p role="alert" className="mt-3 text-sm">{error}</p>}
    {(stale || !saved && error) && <div className="mt-3 text-sm">
      {stale && <p>Hãy chép phần đang gõ nếu muốn giữ. Tải lại sẽ mở bản đã lưu mới nhất.</p>}
      <button className="lh-text-button" type="button" onClick={() => {setError(""); reload(n => n+1);}}>
        Tải bản đã lưu
      </button>
    </div>}
  </>;
}
