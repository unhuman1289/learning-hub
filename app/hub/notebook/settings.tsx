"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { RuledPage } from "../../../components/notebook/paper";
import { SketchIcon } from "../sketch-icons";
import { paperAction } from "../paper-bits";
import type { ShelfApi, ShelfSubject } from "../use-shelf";
import { PaperConfirm } from "../paper-confirm";

export function NotebookSettings({ title, heading = "Cài đặt sổ", closeLabel = "Đóng cài đặt", onClose, children }: {
  title: string; heading?: string; closeLabel?: string; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    return () => { panel?.close(); };
  }, []);
  return <dialog ref={dialog} aria-labelledby={headingId} className="notebook-settings"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <RuledPage>
      <button type="button" autoFocus onClick={onClose} aria-label={closeLabel}
        className="absolute right-3 top-3 grid size-11 place-items-center rounded-sm text-accent-paper hover:bg-paper-2">
        <SketchIcon name="close" size={20} />
      </button>
      <h2 id={headingId} className="pr-9 font-print text-3xl">{heading}</h2>
      <p className="font-hand text-lg text-muted-paper">{title}</p>
      {children}
    </RuledPage>
  </dialog>;
}

/** Deleting hides the notebook from the shelf; the server keeps its history. */
export function DeleteNotebook({ subject, shelf, onDeleted }: { subject: ShelfSubject; shelf: ShelfApi; onDeleted: () => void }) {
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function remove() {
    setBusy(true);
    setError("");
    try {
      await shelf.update(subject.id, { revision: subject.revision, status: "archived" });
      await shelf.load();
      onDeleted();
    } catch (cause) {
      setError((cause as Error).message);
      setBusy(false);
      setAsking(false);
    }
  }
  return (
    <section className="mt-10 border-t border-muted/30 pt-4">
      {error && <p role="alert" className="mt-2 rounded-md bg-rose-soft px-3 py-2 text-sm leading-6 text-accent-hover">{error}</p>}
      <button ref={deleteButton} type="button" className={paperAction} hidden={asking} onClick={() => setAsking(true)}>Xoá sổ “{subject.title}”</button>
      <PaperConfirm open={asking} message={`Xoá sổ “${subject.title}”? Sổ sẽ không còn trên kệ và Learn sẽ không soạn bài mới.`}
        confirmLabel={busy ? "Đang xoá…" : "Xoá sổ"} returnFocus={deleteButton}
        onConfirm={() => { if (!busy) void remove(); }} onCancel={() => setAsking(false)} />
    </section>
  );
}
