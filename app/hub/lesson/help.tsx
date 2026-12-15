"use client";

import { lazy, Suspense, useId, useLayoutEffect, useRef, useState } from "react";
import type { ItemView } from "../../../lib/lesson-v2/store";
import { RevealedSolution } from "../lesson-v2/hints";
import { pencilLink } from "../paper-bits";
import "./tutor.css";

const Tutor = lazy(() => import("./tutor"));
type Mode = "menu" | "hint" | "tutor" | "solution";

export function LessonHelp({ current, questions, items, readOnly, disabled, tutor, formatText, onReveal, workError }: {
  current: number; questions: number[]; items: ItemView[]; readOnly: boolean; disabled: boolean; tutor?: {lessonId:string; items:string[]};
  formatText: (text: string) => string; onReveal: (itemId: string, level: "hint1" | "hint2" | "solution") => Promise<void>;
  workError?: string;
}) {
  const [mode, setMode] = useState<Mode>();
  const [picked, setPicked] = useState<number>();
  const sheet = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const available = questions.filter(number => {
    const item = items[number - 1];
    return !item.helpLocked && item.flag !== "item_void" && (!readOnly || item.revealed.hints.length > 0);
  });
  const number = picked ?? (available.includes(current) ? current : available[0]);
  const item = items[number - 1];
  const open = !!item && !!mode;
  const hints = item?.revealed.hints ?? [];
  const next = item && hints.length < item.hintCount ? hints.length ? "hint2" : "hint1" : undefined;

  useLayoutEffect(() => {
    const dialog = sheet.current;
    if (!open || !dialog) return;
    dialog.showModal();
    const viewport = window.visualViewport;
    const fit = () => {
      if (!viewport) return;
      dialog.style.setProperty("--tutor-viewport-height", viewport.height + "px");
      dialog.style.setProperty("--tutor-viewport-bottom", Math.max(0, innerHeight - viewport.height - viewport.offsetTop) + "px");
    };
    fit();
    viewport?.addEventListener("resize", fit);
    viewport?.addEventListener("scroll", fit);
    return () => {
      dialog.close();
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
    };
  }, [open]);
  useLayoutEffect(() => { if (open) heading.current?.focus({ preventScroll: true }); }, [open, mode]);

  function close() {
    sheet.current?.close();
    setMode(undefined);
    setPicked(undefined);
    trigger.current?.focus({ preventScroll: true });
  }
  if (!item) return null;

  return <>
    <button ref={trigger} type="button" className={pencilLink + " min-h-11 shrink-0"}
      aria-haspopup="dialog" aria-expanded={open} onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setPicked(number);
        setMode("menu");
      }}>Trợ giúp</button>
    {open && <dialog ref={sheet} className="tutor-sheet lesson-help" data-mode={mode} aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close(); }}
      onKeyDown={event => {
        if (event.key !== "Tab") return;
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled), select:not(:disabled)"))
          .filter(control => control.getClientRects().length > 0);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey ? event.target !== first && event.target !== heading.current : event.target !== last) return;
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }}
      onClick={event => {
        if (event.target !== event.currentTarget) return;
        const {left,right,top,bottom} = event.currentTarget.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close();
      }}>
      <header className="lesson-help-header">
        <h2 ref={heading} tabIndex={-1} id={titleId}>
          {mode === "hint" ? "Gợi ý" : mode === "tutor" ? "Hỏi Bột" : mode === "solution" ? "Xem đáp án" : "Trợ giúp"} · Câu {number}
        </h2>
        <button type="button" className={pencilLink + " min-h-11 min-w-11"} onClick={close}>Đóng</button>
      </header>
      {mode === "tutor" && tutor
        ? <Suspense fallback={<p role="status" className="lesson-help-body">Đang mở Hỏi Bột…</p>}>
            <Tutor {...tutor} number={number} disabled={disabled} />
          </Suspense>
        : <div className="lesson-help-body">
          {mode === "menu" && <div className="lesson-help-actions">
            {available.length > 1 && <label className="flex min-h-11 items-center gap-2">
              Câu <select aria-label="Câu cần trợ giúp" className="min-h-11" value={number}
                onChange={event => setPicked(Number(event.target.value))}>
                {available.map(question => <option key={question} value={question}>{question}</option>)}
              </select>
            </label>}
            {item.hintCount > 0 && <button type="button" className={pencilLink} onClick={() => setMode("hint")}>Gợi ý</button>}
            {tutor && <button type="button" className={pencilLink} disabled={disabled} onClick={() => setMode("tutor")}>Hỏi Bột</button>}
            {!readOnly && <button type="button" className={pencilLink} disabled={disabled && !item.revealed.solutionSeen}
              onClick={() => setMode("solution")}>Xem đáp án</button>}
          </div>}
          {mode === "hint" && <>
            <div aria-live="polite">
              {hints.map((hint, index) => <p key={index}>Gợi ý {index + 1} · {formatText(hint)}</p>)}
            </div>
            {!readOnly && next && <button type="button" className={pencilLink + " min-h-11"} disabled={disabled}
              onClick={() => void onReveal(item.id, next)}>{hints.length ? "Gợi ý tiếp" : "Mở gợi ý 1"}</button>}
          </>}
          {mode === "solution" && (item.revealed.solutionSeen
            ? <div role="status"><RevealedSolution item={item} formatText={formatText} /></div>
            : <>
              <p>Sau khi xem đáp án, câu này sẽ được ghi là đã xem lời giải.</p>
              <div className="flex flex-wrap gap-x-4">
                <button type="button" className={pencilLink + " min-h-11"} onClick={() => setMode("menu")}>Huỷ</button>
                <button type="button" className={pencilLink + " min-h-11"} disabled={disabled}
                  onClick={() => void onReveal(item.id, "solution")}>Mở đáp án</button>
              </div>
            </>)}
          {mode !== "menu" && workError && <p role="alert">{workError}</p>}
        </div>}
      {mode !== "menu" && <footer className="lesson-help-footer">
        <button type="button" className={pencilLink + " min-h-11"} onClick={() => setMode("menu")}>Về trợ giúp</button>
      </footer>}
    </dialog>}
  </>;
}
