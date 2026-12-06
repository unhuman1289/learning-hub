"use client";

import { words } from "./words";
import { useEffect, useRef, type ReactNode } from "react";
import { SketchIcon } from "./sketch-icons";
import { RuledPage } from "../../components/notebook/paper";

/** A sheet of notebook paper as a modal: focus moves in, Tab stays inside, Escape closes, focus returns. */
export function PaperDialog({ title, labelId, onClose, children, createLayout = false }: { title: string; labelId: string; onClose: () => void; children: ReactNode; createLayout?: boolean }) {
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.querySelector<HTMLElement>("input,select,textarea,button:not([aria-label='Đóng'])")?.focus();
    function key(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
      if (event.key !== "Tab" || !dialog.current) return;
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>("button:not(:disabled),input,textarea,select,a[href]"));
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("keydown", key); previous?.focus(); };
  }, [onClose]);

  if (createLayout) return (
    <div className="lh-create-overlay">
      <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby={labelId} className="lh-width">
        <div className="lh-mast"><span className="lh-brand"><SketchIcon name="house" size={16} />{words.place.brand}</span></div>
        <header className="lh-hero lh-inner-hero">
          <button type="button" className="lh-text-button" onClick={onClose}>‹ Tủ sách</button>
          <p className="lh-kicker">Tủ sách</p>
          <h1 className="lh-title" id={labelId}>{title}</h1>
          <p>Đặt tên và viết ngắn gọn điều bạn muốn học.</p>
        </header>
        {children}
      </section>
    </div>
  );

  return (
    <div className="fixed inset-0 z-30 flex animate-fade-in items-end justify-center bg-ink/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-6" onClick={onClose}>
      <section ref={dialog} role="dialog" aria-modal="true" aria-labelledby={labelId} onClick={(event) => event.stopPropagation()} className="max-h-[92dvh] w-full max-w-xl animate-sheet-in overflow-auto rounded-t-xl shadow-page sm:rounded-md">
        <RuledPage>
          <button type="button" aria-label="Đóng" onClick={onClose} className="notebook-button absolute right-3 top-3 size-11 text-muted hover:text-ink"><SketchIcon name="close" size={20} /></button>
          <h2 id={labelId} className="relative top-2.5 font-hand text-[28px] leading-[3.5rem] text-accent">{title}</h2>
          {children}
        </RuledPage>
      </section>
    </div>
  );
}

export { fieldClass, labelClass } from "./paper-fields";
