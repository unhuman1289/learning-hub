"use client";

import { useEffect, useRef, useState } from "react";
import { learningTracks } from "../../lib/daily-policy";
import { coverTitle, trackInfo } from "./model";
import { PaperDialog, fieldClass, labelClass } from "./paper-dialog";
import { buttonClass } from "./ui";
import type { NewSubject, ShelfApi, ShelfSubject } from "./use-shelf";

function suggestedTitle(goal: string) {
  const opening = goal.trim().split(/[.!?;\n]/u, 1)[0].trim().replace(/\s+/gu, " ");
  if (opening.length <= 60) return opening || goal.trim().slice(0, 60).toWellFormed();
  const clipped = opening.slice(0, 60);
  return (clipped.replace(/\s+\S*$/u, "") || clipped.toWellFormed()) + "…";
}

/**
 * Opens a notebook: either one of the five prepared notebooks (with their foundation lessons)
 * or a new topic. A new topic waits in "đang lập lộ trình" until its skill map exists.
 */
export function NewNotebookDialog({ shelf, forName, onClose, onCreated }: {
  shelf: ShelfApi; forName: string | null; onClose: () => void; onCreated: (subject: ShelfSubject) => void;
}) {
  const prepared = learningTracks.filter(track =>
    !shelf.subjects?.some(subject => subject.legacyTrack === track || subject.title === track));
  const [usePrepared, setUsePrepared] = useState(false);
  const goalField = useRef<HTMLTextAreaElement>(null);
  const preparedField = useRef<HTMLSelectElement>(null);
  const [legacyTrack, setLegacyTrack] = useState<string>(prepared[0] ?? "");
  const selectedTrack = prepared.find(track => track === legacyTrack) ?? prepared[0];
  const [title, setTitle] = useState<string>();
  const [goal, setGoal] = useState("");
  const [allowSupplemental, setAllowSupplemental] = useState(false);
  const suggestion = suggestedTitle(goal);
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
    setAllowSupplemental(false);
    requestAnimationFrame(() => (next ? preparedField : goalField).current?.focus());
  }

  const canSubmit = usePrepared ? !!selectedTrack : !!goal.trim();

  async function submit() {
    if (creating.current || !canSubmit) return;
    creating.current = true;
    setBusy(true);
    setError("");
    const sourceScope = allowSupplemental ? "supplemental" : "notebook";
    const input: NewSubject = usePrepared
      ? { legacyTrack: selectedTrack, sourceScope }
      : { title: title?.trim() || suggestion, goal: goal.trim(), sourceScope };
    try {
      setCreated(await shelf.create(input));
    } catch (cause) {
      setError((cause as Error).message);
      creating.current = false;
      setBusy(false);
    }
  }

  return (
    <PaperDialog title={forName ? `Sổ mới cho ${forName}` : "Tạo sổ học"} createLayout labelId="new-notebook-title" onClose={onClose} closeDisabled={busy}>
      <form className="lh-create-spread lh-panel lh-sheet grid gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {usePrepared ? (
          <label className={labelClass}>Sổ có sẵn
            <select ref={preparedField} data-dialog-initial-focus disabled={busy} value={selectedTrack ?? ""} onChange={(event) => setLegacyTrack(event.target.value)} className={fieldClass}>
              {prepared.map((track) => <option key={track} value={track}>{coverTitle[track]} · {trackInfo(track).title}</option>)}
            </select>
          </label>
        ) : (
          <>
            <label className={labelClass}>Bạn muốn học gì?
              <textarea ref={goalField} data-dialog-initial-focus disabled={busy} required value={goal} maxLength={2000} rows={3}
                placeholder="Ví dụ: Ôn phân số lớp 7 bằng bài tập ngắn"
                onChange={(event) => setGoal(event.target.value)} className={fieldClass} />
            </label>
            <label className={labelClass}>Tên sổ
              <input value={title ?? suggestion} disabled={busy} maxLength={80} placeholder={suggestion || "Gợi ý từ mục tiêu học"}
                onChange={(event) => setTitle(event.target.value)} className={fieldClass} />
            </label>
          </>
        )}
        <fieldset className="border-t border-rule pt-2">
          <legend className={labelClass}>Nguồn học</legend>
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input type="checkbox" checked={allowSupplemental} disabled={busy}
              onChange={event => setAllowSupplemental(event.target.checked)} />
            Cho phép dùng nguồn bổ sung đã được duyệt
          </label>
          {!allowSupplemental && <p className="text-sm text-muted-paper">Chỉ dùng tài liệu đã gắn với sổ này.</p>}
        </fieldset>
        {error && <p role="alert" className="rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">{error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          {prepared.length > 0 && (
            <button type="button" disabled={busy} onClick={switchNotebookType} className={buttonClass("secondary", "lh-cta text-left")}>
              {usePrepared ? "Tạo sổ theo chủ đề mới" : "Dùng sổ có sẵn"}
            </button>
          )}
          <div className="ml-auto flex flex-wrap justify-end gap-2">
            <button type="button" disabled={busy} onClick={onClose} className="lh-text-button">Huỷ</button>
            <button type="submit" disabled={busy || !canSubmit} className={buttonClass("primary","lh-cta")}>{busy ? "Đang mở…" : "Mở sổ"}</button>
          </div>
        </div>
      </form>
    </PaperDialog>
  );
}
