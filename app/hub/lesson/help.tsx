"use client";

import { lazy, Suspense, useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { BookOpenCheck, Lightbulb, X } from "lucide-react";
import type { ItemView } from "../../../lib/lesson-v2/store";
import { RevealedSolution } from "../lesson-v2/hints";
import { TutorPet } from "./tutor-pet";
import "./tutor.css";

const Tutor = lazy(() => import("./tutor"));
type Activity = "think" | "nod" | "listen";
type Level = "hint1" | "hint2" | "solution";
const sidePanel = "(min-width: 42rem) and (orientation: landscape)";

export function LessonHelp({ current, item, unavailable, tutor, formatText, onReveal }: {
  current: number;
  item?: ItemView;
  unavailable: string;
  tutor?: { lessonId: string; ownerId: string };
  formatText: (text: string) => string;
  onReveal: (itemId: string, level: Level) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [wave, setWave] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  return <>
    <button ref={trigger} type="button" className="reader-bot-trigger" aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => {
        if (open) setOpen(false);
        else { setWave(value => value + 1); setOpen(true); }
      }}>
      <TutorPet size="corner" state={open ? "listen" : "idle"} /> Bột
    </button>
    {open && <HelpPanel id={panelId} current={current} item={item} unavailable={unavailable} tutor={tutor}
      formatText={formatText} onReveal={onReveal} trigger={trigger} key={wave}
      close={() => setOpen(false)} />}
  </>;
}

function HelpPanel({ id, current, item, unavailable, tutor, formatText, onReveal, trigger, close }: {
  id: string;
  current: number;
  item?: ItemView;
  unavailable: string;
  tutor?: { lessonId: string; ownerId: string };
  formatText: (text: string) => string;
  onReveal: (itemId: string, level: Level) => Promise<boolean>;
  trigger: React.RefObject<HTMLButtonElement | null>;
  close: () => void;
}) {
  const [wave, setWave] = useState(true);
  const [activity, setActivity] = useState<{ item?: string; state: Activity }>({ state: "listen" });
  const itemId = item?.id;
  const petState = activity.item === itemId ? activity.state : "listen";
  const updateActivity = useCallback((state: Activity) => setActivity({ item: itemId, state }), [itemId]);

  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const panel = dialog.current;
    const opener = trigger.current;
    if (!panel) return;
    const layout = window.matchMedia(sidePanel);
    const viewport = window.visualViewport;
    const dock = opener?.closest<HTMLElement>("[data-reader-controls]");
    const fit = () => {
      const height = viewport?.height ?? innerHeight;
      const bottom = Math.max(0, innerHeight - height - (viewport?.offsetTop ?? 0));
      panel.style.setProperty("--reader-visible-height", height + "px");
      panel.style.setProperty("--reader-visible-bottom", bottom + "px");
      if (layout.matches) {
        const dockTop = dock?.getBoundingClientRect().top ?? innerHeight;
        const clearance = height < 320 ? 8 : Math.max(8, innerHeight - bottom - dockTop + 8);
        panel.style.setProperty("--reader-dock-space", clearance + "px");
      }
    };
    const position = () => {
      const focused = panel.contains(document.activeElement) ? document.activeElement as HTMLElement : heading.current;
      if (panel.open) panel.close();
      if (layout.matches) panel.show();
      else panel.showModal();
      focused?.focus({ preventScroll: true });
      fit();
    };
    position();
    const flow = dock?.parentElement;
    const observer = new ResizeObserver(fit);
    if (flow) observer.observe(flow);
    window.addEventListener("scroll", fit, { passive: true });
    layout.addEventListener("change", position);
    viewport?.addEventListener("resize", fit);
    viewport?.addEventListener("scroll", fit);
    return () => {
      panel.close();
      opener?.focus({ preventScroll: true });
      observer.disconnect();
      window.removeEventListener("scroll", fit);
      layout.removeEventListener("change", position);
      viewport?.removeEventListener("resize", fit);
      viewport?.removeEventListener("scroll", fit);
    };
  }, [trigger]);
  useLayoutEffect(() => {
    const timeout = setTimeout(() => setWave(false), 750);
    return () => clearTimeout(timeout);
  }, []);
  return <dialog id={id} ref={dialog} className="reader-help" data-reader-help aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      if (event.key === "Escape") { event.preventDefault(); close(); }
      if (event.key !== "Tab" || !event.currentTarget.matches(":modal")) return;
      const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled)"))
        .filter(control => control.getClientRects().length > 0);
      if (event.shiftKey ? event.target !== controls[0] && event.target !== heading.current : event.target !== controls.at(-1)) return;
      event.preventDefault();
      (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
    }}>
    <header className="reader-help-header">
      <TutorPet size="corner" state={petState === "listen" && wave ? "greet" : petState} />
      <h2 id={titleId} ref={heading} tabIndex={-1}>Bột{item && <> · <span>Câu {current}</span></>}</h2>
      <button type="button" aria-label="Đóng Bột" className="reader-help-close" onClick={close}><X size={20} aria-hidden /></button>
    </header>
    <QuestionHelp key={item?.id ?? "none"} item={item} number={current} unavailable={unavailable}
      tutor={tutor} formatText={formatText} onReveal={onReveal} onActivity={updateActivity} />
  </dialog>;
}

function QuestionHelp({ item, number, unavailable, tutor, formatText, onReveal, onActivity }: {
  item?: ItemView;
  number: number;
  unavailable: string;
  tutor?: { lessonId: string; ownerId: string };
  formatText: (text: string) => string;
  onReveal: (itemId: string, level: Level) => Promise<boolean>;
  onActivity: (state: Activity) => void;
}) {
  const [mode, setMode] = useState<"hint" | "solution">();
  const [loading, setLoading] = useState<Level>();
  const [failed, setFailed] = useState(false);
  const [chatActivity, setChatActivity] = useState<Activity>("listen");
  const [revealedNow, setRevealedNow] = useState(false);
  const activity = loading || chatActivity === "think" ? "think" : revealedNow ? "nod" : chatActivity;
  useLayoutEffect(() => { onActivity(activity); }, [activity, onActivity]);
  const receipt = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const hints = item?.revealed.hints ?? [];
  const seen = !!(item?.revealed.solutionSeen && item.revealed.solution);
  const solution = !!item?.revealed.solution;
  const next = item && hints.length < item.hintCount ? hints.length ? "hint2" : "hint1" : undefined;
  const hintUnavailable = unavailable || (item && !item.hintCount ? "Câu này chưa có gợi ý." : "");
  const answerNote = unavailable || (!seen ? "Mở ngay · tính là đã xem" : "");

  const showReceipt = useCallback(() => {
    const result = receipt.current;
    const log = result?.closest(".tutor-messages");
    if (!result || !log) return;
    log.scrollTop += result.getBoundingClientRect().top - log.getBoundingClientRect().top;
    // On a short viewport the sheet itself also scrolls to reach Đáp án.
    // Bring the history back below Close without moving focus or the reader.
    const panel = log.closest<HTMLDialogElement>(".reader-help");
    if (mode === "solution" && panel) panel.scrollTop = 0;
  }, [mode]);
  useLayoutEffect(() => {
    if (mode && !loading) showReceipt();
  }, [mode, loading, hints.length, seen, failed, showReceipt]);

  async function show(level: Level) {
    if (!item || loading) return;
    setFailed(false);
    const destination = level === "solution" ? "solution" : "hint";
    if (level === "solution" ? seen || (solution && unavailable) : (!next || unavailable) && hints.length) { setMode(destination); showReceipt(); return; }
    setRevealedNow(false);
    setLoading(level);
    setMode(destination);
    const ok = await onReveal(item.id, level);
    setLoading(undefined);
    setFailed(!ok);
    setRevealedNow(ok);
  }

  const help = mode && <div ref={receipt} className="reader-help-result" role="status">
    {mode === "hint" && hints.map((hint, index) => <p key={index}><strong>Gợi ý {index + 1}</strong> · {formatText(hint)}</p>)}
    {mode === "solution" && !loading && !failed && solution && item && (seen || unavailable) &&
      <RevealedSolution item={item} formatText={formatText} />}
    {loading && <p>Đang mở…</p>}
    {failed && <p>Chưa nhận được {mode === "hint" ? "gợi ý" : "đáp án"}. Bạn có thể thử lại khi kết nối ổn định.</p>}
  </div>;

  return <>
    {item && tutor && !unavailable
      ? <Suspense fallback={<div className="tutor-messages" role="status">Đang mở Hỏi Bột…{help}</div>}>
          <Tutor {...tutor} itemId={item.id} number={number} disabled={!!loading} onActivity={state => { setRevealedNow(false); setChatActivity(state); }}>{help}</Tutor>
        </Suspense>
      : <div className="tutor-messages">{unavailable && <p>{unavailable}</p>}{help}</div>}
    <div className="reader-help-actions" aria-describedby={unavailable ? undefined : reasonId}>
      <button type="button" className="reader-hint" disabled={!!loading || (!hints.length && !!hintUnavailable)}
        aria-describedby={hintUnavailable ? reasonId : undefined}
        onClick={() => void show(unavailable || !next ? "hint1" : next)}>
        <Lightbulb size={17} aria-hidden />{mode === "hint" && next && hints.length ? "Gợi ý tiếp" : "Gợi ý"}
      </button>
      <button type="button" className="reader-answer" disabled={!!loading || (!!unavailable && !solution)}
        aria-describedby={answerNote ? reasonId : undefined} onClick={() => void show("solution")}>
        <BookOpenCheck size={17} aria-hidden />{seen ? "Đã xem đáp án" : "Đáp án"}
      </button>
      <p className="reader-help-note" id={reasonId}>{[hintUnavailable, answerNote].filter((value, i, all) => value && all.indexOf(value) === i).join(" · ")}</p>
    </div>
  </>;
}
