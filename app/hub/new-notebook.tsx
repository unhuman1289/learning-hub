"use client";

import { detectNotebookOnly, type SourceScope } from '../../lib/subjects/source-scope';
import { SourceScopeField } from './source-scope-field';
import { useEffect, useRef, useState } from "react";
import { learningTracks } from "../../lib/daily-policy";
import { coverTitle, trackInfo } from "./model";
import { PaperDialog, fieldClass, labelClass } from "./paper-dialog";
import { buttonClass } from "./ui";
import type { NewSubject, ShelfApi, ShelfSubject } from "./use-shelf";

/**
 * Opens a notebook: either one of the five prepared notebooks (with their foundation lessons)
 * or a new topic. A new topic waits in "đang lập lộ trình" until its skill map exists.
 */
export function NewNotebookDialog({ shelf, forName, onClose, onCreated }: {
  shelf: ShelfApi; forName: string | null; onClose: () => void; onCreated: (subject: ShelfSubject) => void;
}) {
  const onShelf = new Set((shelf.subjects ?? []).map((item) => item.legacyTrack).filter(Boolean));
  const prepared = learningTracks.filter((track) => !onShelf.has(track));
  const [usePrepared, setUsePrepared] = useState(false);
  const titleField = useRef<HTMLInputElement>(null);
  const preparedField = useRef<HTMLSelectElement>(null);
  const [legacyTrack, setLegacyTrack] = useState<string>(prepared[0] ?? "");
  const selectedTrack = prepared.find(track => track === legacyTrack) ?? prepared[0];
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [choice, setChoice] = useState<SourceScope>();
  const sourceScope = choice ?? (!usePrepared && detectNotebookOnly(goal) ? 'notebook' : 'supplemental');
  const [busy, setBusy] = useState(false);
  const creating = useRef(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<ShelfSubject | null>(null);
  useEffect(() => {
    if (!created || !shelf.subjects) return;
    const timer = window.setTimeout(() => onCreated(created), 0);
    return () => window.clearTimeout(timer);
  }, [created, shelf.subjects, onCreated]);

  // Keep the fields and any POST receipt in this scoped component only. Nothing
  // from the form is in the DOM while the shelf is awaiting confirmation.
  if (!shelf.subjects || created) return null;

  function switchNotebookType() {
    const next = !usePrepared;
    setUsePrepared(next);
    requestAnimationFrame(() => (next ? preparedField : titleField).current?.focus());
  }

  const canSubmit = usePrepared ? !!selectedTrack : !!title.trim() && !!goal.trim();

  async function submit() {
    if (creating.current || !canSubmit) return;
    creating.current = true;
    setBusy(true);
    setError("");
    const input: NewSubject = usePrepared
      ? { legacyTrack: selectedTrack, sourceScope: choice }
      : { title: title.trim(), goal: goal.trim(), sourceScope: choice };
    try {
      setCreated(await shelf.create(input));
    } catch (cause) {
      setError((cause as Error).message);
      creating.current = false;
      setBusy(false);
    }
  }

  return (
    <PaperDialog title={forName ? `Sổ mới cho ${forName}` : "Tạo sổ học"} createLayout labelId="new-notebook-title" onClose={onClose}>
      <div className="lh-spread lh-create-spread">
      <form className="lh-panel lh-sheet grid gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {usePrepared ? (
          <label className={labelClass}>Sổ có sẵn
            <select ref={preparedField} value={selectedTrack ?? ""} onChange={(event) => setLegacyTrack(event.target.value)} className={fieldClass}>
              {prepared.map((track) => <option key={track} value={track}>{coverTitle[track]} · {trackInfo(track).title}</option>)}
            </select>
          </label>
        ) : (
          <label className={labelClass}>Tên sổ
            <input ref={titleField} required value={title} maxLength={80} placeholder="Ví dụ: Toán 7" onChange={(event) => setTitle(event.target.value)} className={fieldClass} />
          </label>
        )}
        {!usePrepared && (
          <div>
            <label className={labelClass}>Bạn muốn học gì?
              <textarea required value={goal} maxLength={2000} rows={3}
                placeholder="Ví dụ: Ôn phân số lớp 7 bằng bài tập ngắn, theo sách Kết nối tri thức."
                onChange={(event) => setGoal(event.target.value)} className={fieldClass} />
            </label>
          </div>
        )}
        <SourceScopeField value={sourceScope} onChange={setChoice} disabled={busy} />
        {error && <p role="alert" className="rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          {prepared.length > 0 && (
            <button type="button" disabled={busy} onClick={switchNotebookType} className={buttonClass("secondary", "lh-cta text-left")}>
              {usePrepared ? "Tạo sổ theo chủ đề mới" : "Dùng sổ có sẵn"}
            </button>
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button type="button" onClick={onClose} className="lh-text-button">Huỷ</button>
            <button type="submit" disabled={busy || !canSubmit} className={buttonClass("primary","lh-cta")}>{busy ? "Đang mở…" : "Mở sổ"}</button>
          </div>
        </div>
      </form>
      <aside className="lh-create-aside">
        <p className="lh-kicker">Mục tiêu học</p>
        <p>Ghi điều bạn muốn học, trình độ hoặc tên sách để chuẩn bị bài đầu tiên.</p>
      </aside>
      </div>
    </PaperDialog>
  );
}
