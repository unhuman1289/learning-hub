"use client";

import { startTransition, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { RuledPage } from "../../../components/notebook/paper";
import { rumAfterPaint, rumNavigationStart } from "../rum";
import { lessonPageWindow } from "./page-window";
import { buttonClass } from "../ui";
import { BookOpen, FileText, List } from "lucide-react";
import "./reader-workspace.css";

type Side = "left" | "right";
type Corner = "top" | "bottom";
const readerTabs = ["materials", "work", "summary"] as const;
type ReaderTab = typeof readerTabs[number];

/** A swipe this far (px) turns the page; shorter pulls spring back. */
const SWIPE = 64;
const interactiveSelector = "input, textarea, select, button:not([data-turn-edge]), a, summary, [contenteditable], dialog, [role=dialog]";

export function LessonFlow({ initialItem, positions, onPosition, initialWork, onWorkStart, groups: groupedPages, deferGrouping, count, materials, paperHeader, page, workError, locked: blocked, help, hint = false, onHintSeen = () => {} }: {
  initialItem: () => { number: number; resume?: boolean };
  positions: string[];
  onPosition?: (position: string, work?: { position: string; scrollY: number }) => void;
  initialWork: () => { number: number; scrollY: number } | undefined;
  onWorkStart?: () => void;
  groups: number[][];
  deferGrouping: boolean;
  count: number;
  materials: ReactNode;
  paperHeader: ReactNode;
  page: (index: number, jump: (index: number) => void, active: boolean, activate: () => void) => ReactNode;
  workError?: string;
  locked: boolean;
  help: (current: number) => ReactNode;
  /** Show "Chạm mép giấy để lật" until the learner first turns a page. */
  hint?: boolean;
  onHintSeen?: () => void;
}) {
  performance.mark("f3:flow-render-start");
  const [initial] = useState(initialItem);
  const [selected, setSelected] = useState(() => positions[initial.number]);
  // A resumed question can be below earlier questions on the final sheet.
  // Mount that sheet immediately so regrouping cannot move the answer after restoration.
  const preparingGroups = deferGrouping && !initial.resume;
  const groups = preparingGroups ? positions.slice(1, -1).map((_, index) => [index + 1]) : groupedPages;
  const locked = blocked || preparingGroups;
  const [activeQuestion, setActiveQuestion] = useState<number>();
  const [materialsVisited, setMaterialsVisited] = useState(false);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [keptWork, setKeptWork] = useState<number>();
  const materialsPage = useRef<HTMLDivElement>(null);
  const paperView = useRef<{ focus?: HTMLElement; scrollY: number }>({ scrollY: 0 });
  const materialsView = useRef<{ focus?: HTMLElement; scrollY: number }>({ scrollY: 0 });
  const restoreTab = useRef(false);
  const summaryReturnFocus = useRef<{ id: string; selection?: [number, number] } | undefined>(undefined);
  const [direction, setDirection] = useState<"next" | "previous">();
  const root = useRef<HTMLDivElement>(null);
  const paper = useRef<HTMLDivElement>(null);
  const paperId = useId();
  const positioned = useRef<string>(undefined);
  const [initialWorkPosition] = useState(() => initial.number <= count ? { number: initial.number, scrollY: 0 } :
    initialWork() ?? { number: count ? 1 : 0, scrollY: 0 });
  const workPosition = useRef(initialWorkPosition);
  const restoreWork = useRef<number | null>(null);
  const pendingTurn = useRef(false);
  const questionStarted = useRef<number | undefined>(undefined);
  const measuredQuestion = useRef(false);
  const touch = useRef<{ x: number; y: number; corner: Corner } | null>(null);
  const pageHeights = useRef(new Map<number, number>());
  const pages = [[0], ...groups, [count + 1]];
  const target = Math.max(0, positions.indexOf(selected));
  const index = Math.max(0, pages.findIndex(numbers => numbers.includes(target)));
  const end = index === pages.length - 1;
  const current = pages[index];
  const first = current[0];
  const question = index > 0 && !end;
  const readerTab: ReaderTab = materialsOpen ? "materials" : end ? "summary" : "work";
  const visibleWork = question ? lessonPageWindow(groups, target) : [current];
  // Keep the worksheet window alive behind the summary, including its audio and reveal state.
  const renderedPages = end && keptWork !== undefined
    ? [...(keptWork === 0 ? [pages[0]] : lessonPageWindow(groups, keptWork)), current]
    : visibleWork;

  useLayoutEffect(() => {
    if (!restoreTab.current) return;
    restoreTab.current = false;
    const view = materialsOpen ? materialsView.current : paperView.current;
    const container = materialsOpen ? materialsPage.current : paper.current;
    const focus = view.focus && container?.contains(view.focus)
      ? view.focus : container?.querySelector<HTMLElement>("[data-active] [data-lesson-heading], [data-active] [data-question-number], [data-materials-heading]");
    focus?.focus({ preventScroll: true });
    window.scrollTo({ top: view.scrollY, behavior: "instant" });
  }, [materialsOpen]);

  function switchReaderTab(next: ReaderTab) {
    if (next === readerTab || pendingTurn.current || document.documentElement.dataset.lessonTurn) return;
    const open = next === "materials";
    const nextPosition = next === "summary" && !end ? count + 1 : next === "work" && end ? workPosition.current.number : undefined;
    if (nextPosition !== undefined && locked) return;
    const origin = materialsOpen ? materialsView.current : paperView.current;
    origin.scrollY = window.scrollY;
    const changePosition = nextPosition === undefined ? undefined : positionUpdate(nextPosition);
    const turnDirection = readerTabs.indexOf(next) > readerTabs.indexOf(readerTab) ? "next" : "previous";
    pendingTurn.current = true;
    const update = () => {
      pendingTurn.current = false;
      if (!paper.current) return;
      if (open) setMaterialsVisited(true);
      restoreTab.current = !changePosition;
      setMaterialsOpen(open);
      if (changePosition) {
        if (next === "work") restoreWork.current = workPosition.current.scrollY;
        changePosition();
      }
    };
    void import("./turn-leaf").then(({ turnLeaf }) => {
      if (!root.current || document.documentElement.dataset.lessonTurn) {
        pendingTurn.current = false;
        return;
      }
      turnLeaf(paperId, turnDirection, update, { readerDock: true });
    }, update);
  }

  useEffect(() => {
    // Includes an unfinished question restored directly after reopening.
    if (question && !materialsOpen) onWorkStart?.();
  }, [question, target, materialsOpen, onWorkStart]);

  useLayoutEffect(() => { performance.mark("f3:flow-commit"); }, []);
  useLayoutEffect(() => { pendingTurn.current = false; }, [selected]);

  useEffect(() => {
    const leaf = paper.current;
    if (!leaf) return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const number = Number((entry.target as HTMLElement).dataset.questionPage);
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height;
        if (number && height > 0) pageHeights.current.set(number, height);
      }
    });
    leaf.querySelectorAll<HTMLElement>("[data-question-page]").forEach(element => observer.observe(element));
    return () => observer.disconnect();
  }, [index, groups]);

  useEffect(() => {
    const started = questionStarted.current ?? rumNavigationStart("first_question");
    if (question && started !== undefined && !measuredQuestion.current) {
      performance.mark("f3:flow-effect");
      requestAnimationFrame(() => performance.mark("f3:question-frame"));
      return rumAfterPaint("first_question", started, () => {
        measuredQuestion.current = true;
      });
    }
  }, [question]);

  function positionUpdate(next: number) {
    const nextPosition = positions[next];
    const work = next === count + 1 && target <= count ? { number: activeQuestion ?? target, scrollY: materialsOpen ? paperView.current.scrollY : window.scrollY } : undefined;
    const field = paperView.current.focus;
    const returnFocus = work && field?.id && paper.current?.contains(field) ? {
      id: field.id, selection: field instanceof HTMLTextAreaElement ? [field.selectionStart, field.selectionEnd] as [number, number] : undefined,
    } : undefined;
    return () => {
      if (!paper.current) return;
      if (work) {
        setKeptWork(work.number);
        workPosition.current = work;
        summaryReturnFocus.current = returnFocus;
      }
      setDirection(next > target ? "next" : "previous");
      setSelected(nextPosition);
      setActiveQuestion(undefined);
      onPosition?.(nextPosition, work && { position: positions[work.number], scrollY: work.scrollY });
    };
  }

  function jump(next: number, curl = 0, corner: Corner = "bottom") {
    if (locked || pendingTurn.current || document.documentElement.dataset.lessonTurn ||
      next < 0 || next > count + 1 || next === target) return;
    const direction = next > target ? "next" : "previous";
    const update = positionUpdate(next);
    if (materialsOpen || current.includes(next)) update();
    else {
      pendingTurn.current = true;
      void import("./turn-leaf").then(({ turnLeaf, turnPrepared }) => {
        const leaf = document.getElementById(paperId);
        if (!leaf || document.documentElement.dataset.lessonTurn) {
          pendingTurn.current = false;
          return;
        }
        const nextFirst = groups.find(group => group.includes(next))?.[0];
        const outgoing = leaf.querySelector<HTMLElement>(`[data-question-page="${first}"]`);
        const incoming = nextFirst === undefined ? null : leaf.querySelector<HTMLElement>(`[data-question-page="${nextFirst}"]`);
        const oldHeight = pageHeights.current.get(first);
        const nextHeight = nextFirst === undefined ? undefined : pageHeights.current.get(nextFirst);
        if (question && outgoing && incoming && oldHeight && nextHeight) {
          turnPrepared(leaf, outgoing, incoming, { old: oldHeight, next: nextHeight }, direction,
            () => startTransition(update), curl, corner);
        } else turnLeaf(paperId, direction, update, { curl, corner });
      }, () => {
        if (document.getElementById(paperId)) update();
        else pendingTurn.current = false;
      });
    }
  }

  function turn(offset: number, curl = 0, corner: Corner = "bottom") {
    const next = pages[index + offset]?.[0];
    if (next !== undefined) jump(next, curl, corner);
  }

  useEffect(() => {
    if (!initial.resume) return;
    const container = root.current;
    const frame = requestAnimationFrame(() => {
      stop();
      const item = container?.querySelector<HTMLElement>(`[data-active] [data-lesson-item="${initial.number}"]`);
      if (item && !document.activeElement?.matches("input, textarea, select, [contenteditable]") &&
        !document.querySelector("dialog[open]")) showResumedAnswer(item);
    });
    function stop() {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", stop, true);
      document.removeEventListener("wheel", stop, true);
      document.removeEventListener("keydown", stop, true);
    }
    // Yield to input that arrives before the first scroll.
    document.addEventListener("pointerdown", stop, true);
    document.addEventListener("wheel", stop, { capture: true, passive: true });
    document.addEventListener("keydown", stop, true);
    return stop;
  }, [initial]);

  useEffect(() => {
    if (!direction || positioned.current === selected) return;
    const position = () => {
      positioned.current = selected;
      const section = root.current;
      const activePage = paper.current?.querySelector("[data-active]");
      const heading = activePage?.querySelector<HTMLElement>(`[data-question-number="${target}"], [data-lesson-heading]`);
      if (restoreWork.current !== null) {
        const saved = summaryReturnFocus.current;
        const field = saved ? document.getElementById(saved.id) : null;
        const answer = field?.closest("[data-active]") ? field : heading;
        answer?.focus({ preventScroll: true });
        if (answer instanceof HTMLTextAreaElement && saved?.selection) answer.setSelectionRange(...saved.selection);
        window.scrollTo({ top: restoreWork.current, behavior: "instant" });
        restoreWork.current = null;
      } else {
        // A prepared question can receive focus before this transition commits.
        if (activePage?.querySelector(`[data-lesson-item="${target}"]:focus-within`)) return;
        heading?.focus({ preventScroll: true });
        if (target !== first) heading?.scrollIntoView({ block: "start" });
        else if (section && section.getBoundingClientRect().top < 85) section.scrollIntoView({ block: "start" });
      }
    };
    if (document.documentElement.dataset.lessonTurn) {
      document.addEventListener("lesson-turn-finished", position, { once: true });
      return () => document.removeEventListener("lesson-turn-finished", position);
    }
    position();
  }, [direction, first, target, selected]);

  const edges = useRef(new Map<string, HTMLElement>());
  function keepEdge(key: string, element: HTMLElement | null) {
    if (element) edges.current.set(key, element);
    else edges.current.delete(key);
  }
  const frame = useRef(0);

  /** Lift one corner as far as the finger has pulled it (0 = at rest, 1 = turn threshold). */
  function pull(side: Side | null, amount = 0, corner: Corner = "bottom") {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(() => {
      for (const [key, edge] of edges.current) {
        if (key === side + "-" + corner && amount > 0) {
          edge.dataset.pulled = "";
          edge.style.setProperty("--pull", Math.min(amount, 1.25).toFixed(3));
        } else if ("pulled" in edge.dataset) {
          delete edge.dataset.pulled;
          edge.style.removeProperty("--pull");
        }
      }
    });
  }

  function turnFrom(offset: 1 | -1, corner: Corner, started: number) {
    if (locked) return;
    if (index === 0 && offset === 1 && pages[1]?.[0] <= count) questionStarted.current = started;
    const edge = edges.current.get((offset > 0 ? "right" : "left") + "-" + corner);
    const curl = edge?.querySelector<HTMLElement>("[data-curl]")?.getBoundingClientRect().width ?? 0;
    if (hint && pages[index + offset]) onHintSeen();
    turn(offset, curl, corner);
  }

  /** A swipe lifts the top corner when it starts in the upper half of a sheet whose top is on screen. */
  function cornerAt(y: number): Corner {
    const sheet = paper.current?.getBoundingClientRect();
    if (!sheet || sheet.top < 0) return "bottom";
    return y < (sheet.top + Math.min(sheet.bottom, innerHeight)) / 2 ? "top" : "bottom";
  }

  function clearTouch() {
    const start = touch.current;
    touch.current = null;
    return start;
  }

  const nextNumbers = pages[index + 1];
  const nextLabel = index === 0 ? "Bắt đầu bài" : nextNumbers?.[0] === count + 1 ? "Xem tổng kết" : "Câu tiếp";
  const protectedContent = interactiveSelector + ", label, pre, table, [data-reader-materials], [data-reader-controls], [data-reader-help]";

  function activate(number: number) {
    if (materialsOpen || !question || !current.includes(number) || activeQuestion === number) return;
    setActiveQuestion(number);
    onPosition?.(positions[number]);
  }
  function activateFrom(element: Element) {
    const item = element.closest<HTMLElement>("[data-lesson-item]");
    if (item) activate(Number(item.dataset.lessonItem));
  }

  return <div ref={root} className="lesson-flow scroll-mt-24" tabIndex={-1}
    aria-label="Các trang bài học"
    onFocus={event => {
      if (materialsPage.current?.contains(event.target)) materialsView.current.focus = event.target;
      else if (paper.current?.contains(event.target) && !event.target.matches("[data-turn-edge]")) paperView.current.focus = event.target;
      if (event.target.matches("input, textarea, select, [contenteditable], [role=radio], [role=checkbox]")) activateFrom(event.target);
    }}
    onClickCapture={event => {
      if (event.target instanceof Element && event.target.closest(interactiveSelector + ", label")) activateFrom(event.target);
    }}
    onKeyDown={event => {
      if (materialsOpen || locked || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
          !(event.target instanceof Element) || event.target.closest(protectedContent) || window.getSelection()?.toString()) return;
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault();
        turnFrom(event.key === "ArrowRight" ? 1 : -1, "bottom", event.timeStamp);
      }
    }}
    onTouchStart={event => {
      clearTouch();
      pull(null);
      if (locked || event.touches.length !== 1 || !(event.target instanceof Element) ||
          !event.target.closest("[data-turn-edge], [data-turn-corner]")) return;
      const { clientX: x, clientY: y } = event.touches[0];
      touch.current = { x, y, corner: cornerAt(y) };
    }}
    onTouchMove={event => {
      const start = touch.current;
      if (!start || event.touches.length !== 1) { clearTouch(); pull(null); return; }
      const { clientX, clientY } = event.touches[0];
      const dx = clientX - start.x, dy = clientY - start.y;
      if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { clearTouch(); pull(null); return; }
      pull(dx < 0 ? "right" : "left", Math.abs(dx) / SWIPE, start.corner);
    }}
    onTouchCancel={() => { clearTouch(); pull(null); }}
    onTouchEnd={event => {
      const start = clearTouch();
      if (locked || !start || event.touches.length || event.changedTouches.length !== 1) { pull(null); return; }
      const dx = event.changedTouches[0].clientX - start.x;
      const dy = event.changedTouches[0].clientY - start.y;
      const offset = dx < 0 ? 1 : -1;
      if (Math.abs(dx) >= SWIPE && Math.abs(dx) > Math.abs(dy) * 1.5 && pages[index + offset]) turnFrom(offset, start.corner, event.timeStamp);
      else pull(null);
    }}>
    <div id={paperId} className="lesson-flow-leaf" onAnimationEnd={event => {
      if (event.animationName === "lesson-leaf-arrive") delete event.currentTarget.dataset.fallbackTurn;
    }}>
      <span className="lesson-flow-curl" aria-hidden="true" />
      <div ref={paper} hidden={materialsOpen} inert={materialsOpen} data-reader-paper>
      {/* jump reads measurement refs only when a learner activates a control. */}
      {/* eslint-disable-next-line react-hooks/refs */}
      {renderedPages.map(numbers => {
        const active = !materialsOpen && numbers.includes(target);
        const pageFirst = numbers[0];
        const pageIsQuestion = pageFirst > 0 && pageFirst <= count;
        return <div key={positions[pageFirst]} data-question-page={pageIsQuestion ? pageFirst : undefined}
          data-active={active ? "" : undefined} inert={!active} aria-hidden={active ? undefined : true}
          className="lesson-flow-window-page">
      <RuledPage as="section" className="lesson-flow-page">
        {paperHeader}
        <div className="lesson-flow-questions">
          {numbers.map(number => <div key={positions[number]} data-lesson-item={pageIsQuestion ? number : undefined}
            className="min-w-0">{page(number, jump, active, () => activate(number))}</div>)}
        </div>
        {active && !end && workError && <p role="alert" className="mt-2 text-brick">{workError}</p>}
        {hint && !end && <p className="lesson-flow-hint font-hand">Chạm mép giấy để lật</p>}
        {active && <div className="mt-4">
          {!end && <button type="button" className={buttonClass("primary", "reader-primary")} disabled={locked}
            onClick={event => turnFrom(1, "bottom", event.timeStamp)}>{nextLabel}</button>}

          {index > 0 && <>
            <button type="button" ref={element => keepEdge("left-bottom", element)} data-turn-edge="left" data-side="left" data-corner="bottom"
              className="lesson-flow-edge" disabled={locked} aria-hidden="true" tabIndex={-1} aria-label="Trang trước" onClick={event => turnFrom(-1, "bottom", event.timeStamp)}>
              <span data-curl aria-hidden="true" />
            </button>
            <span ref={element => keepEdge("left-top", element)} data-turn-corner="left" data-side="left" data-corner="top" aria-hidden="true"
              className="lesson-flow-edge" data-disabled={locked || undefined} onClick={event => turnFrom(-1, "top", event.timeStamp)}>
              <span data-curl />
            </span>
          </>}
          {!end && <>
            <button type="button" ref={element => keepEdge("right-bottom", element)} data-turn-edge="right" data-side="right" data-corner="bottom"
              className="lesson-flow-edge" disabled={locked} aria-hidden="true" tabIndex={-1} aria-label={nextLabel} onClick={event => turnFrom(1, "bottom", event.timeStamp)}>
              <span data-curl aria-hidden="true" />
            </button>
            <span ref={element => keepEdge("right-top", element)} data-turn-corner="right" data-side="right" data-corner="top" aria-hidden="true"
              className="lesson-flow-edge" data-disabled={locked || undefined} onClick={event => turnFrom(1, "top", event.timeStamp)}>
              <span data-curl />
            </span>
          </>}
        </div>}
      </RuledPage>
      </div>;
      })}
    </div>
    {materialsVisited && <div ref={materialsPage} hidden={!materialsOpen} inert={!materialsOpen} data-reader-materials>
      <RuledPage as="section" className="lesson-flow-page reader-materials">
        {paperHeader}
        <h1 tabIndex={-1} data-materials-heading className="mb-3 font-print text-3xl">Tài liệu</h1>
        {materials}
      </RuledPage>
    </div>}
    </div>
    <div className="reader-controls" data-reader-controls>
      <nav className="reader-dock" aria-label="Điều hướng bài học" data-reader-dock>
        <button type="button" aria-current={materialsOpen ? "page" : undefined}
          onClick={() => switchReaderTab("materials")}>
          <FileText size={17} aria-hidden /> Tài liệu
        </button>
        <button type="button" aria-current={!materialsOpen && !end ? "page" : undefined} disabled={locked && end}
          onClick={() => switchReaderTab("work")}><BookOpen size={17} aria-hidden /> Bài làm</button>
        <button type="button" aria-current={!materialsOpen && end ? "page" : undefined} disabled={locked && !end}
          onClick={() => switchReaderTab("summary")}><List size={17} aria-hidden /> Tổng kết</button>
      </nav>
      {help(question && !materialsOpen ? activeQuestion ?? target : 0)}
    </div>
  </div>;
}

function showResumedAnswer(item: HTMLElement) {
  const heading = item.querySelector<HTMLElement>("[data-question-number]");
  if (!heading) return;
  const answer = item.querySelector<HTMLElement>("textarea, fieldset, table") ?? heading;
  const headingTop = heading.getBoundingClientRect().top;
  const field = answer.getBoundingClientRect();
  const viewportTop = window.visualViewport?.offsetTop ?? 0;
  const viewportBottom = viewportTop + (window.visualViewport?.height ?? window.innerHeight);
  const dock = document.querySelector<HTMLElement>("[data-reader-controls], .lh-glass-dock");
  const top = viewportTop + 16;
  const bottom = Math.min(viewportBottom, dock?.getClientRects().length ? dock.getBoundingClientRect().top : Infinity) - 16;
  const available = bottom - top;
  if (available <= 0) return;
  // Keep the prompt and answer together when they fit. On very short screens or
  // with a long prompt, bring the start of the answer itself into view.
  const answerBottom = Math.min(field.bottom, field.top + available);
  const start = answerBottom - headingTop <= available ? headingTop : field.top;
  if (start < top || answerBottom > bottom) window.scrollBy({ top: start - top, behavior: "instant" });
}
