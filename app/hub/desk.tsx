"use client";

import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { LubeckWindow, SeasonItem, useSkyClock } from "./lubeck/window";
import { workerMessage } from "./offline-client";
import { LazyProfileSettings } from "./profile-settings-loader";
import { PaperDialog } from "./paper-dialog";
import { TutorPet } from "./lesson/tutor-pet";
import { nextActions, rankedActions } from "./next-action";
import { TodayBoard } from "./today-board";
import { rumAfterPaint, rumNavigationStart } from "./rum";
import { Bookcase, OakDesk } from "../../components/notebook/house";
import { SpineShelves, type SpineBook } from "../../components/notebook/spine-shelf";
import { berlinKey } from "./model";
import type { LearnerSummary } from "../../lib/learners/list";
import type { ShelfApi } from "./use-shelf";
import { buttonClass } from "./ui";
import type { Route } from "./use-route";

const DeskProgress = lazy(() => import("./desk-progress").then(module => ({ default: module.DeskProgress })));
const LearnedLessons = lazy(() => import("./notebook/history").then(module => ({ default: module.LearnedLessons })));
const ContactBook = lazy(() => import("./guardian/contact-book").then(module => ({ default: module.ContactBook })));

function subscribeNetwork(update: () => void) {
  window.addEventListener("online", update);
  window.addEventListener("offline", update);
  return () => {
    window.removeEventListener("online", update);
    window.removeEventListener("offline", update);
  };
}

function DeskPet({ enabled }: { enabled: boolean }) {
  const [greeting, setGreeting] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => setGreeting(false), 720);
    return () => window.clearTimeout(timer);
  }, [enabled]);
  if (!enabled) return <span aria-hidden="true" className="tutor-pet tutor-pet-corner">
    <span className="tutor-pet-fallback">☺</span>
  </span>;
  return <TutorPet size="desk" state={greeting ? "greet" : "idle"} />;
}

export type Viewing = {
  learners: LearnerSummary[];
  /** The learner whose shelf is shown; null = the signed-in account. */
  id: string | null;
  set: (id: string | null) => void;
};

export function Desk({ name, ownerId, go, shelf, drafts, viewing, canOpenNotebook, onNewNotebook }: {
  ownerId: string;
  name: string;
  go: (route: Route) => void;
  shelf: ShelfApi;
  drafts: Record<string, string>;
  viewing: Viewing;
  canOpenNotebook: boolean;
  onNewNotebook: () => void;
}) {
  // Looking at a child's (guardian) or anyone's (admin) shelf is read-only; their own notes stay private.
  const readOnly = viewing.id !== null;
  // The date, the hour and the greeting are the learner's own; sun, moon and weather are Lübeck's.
  const clock = useSkyClock();
  // How dark it is outside the window; after dusk the desk lamp comes on.
  const [darkness, setDarkness] = useState(0);
  const [showProgress, setShowProgress] = useState(false);
  const [showContactBook, setShowContactBook] = useState(false);
  const [drawer, setDrawer] = useState<"learned" | "settings" | null>(null);
  const selfId = viewing.learners.find((item) => item.relation === "self")?.id;
  const viewedName = readOnly ? viewing.learners.find((item) => item.id === viewing.id)?.name ?? "" : "";
  const today = berlinKey(new Date());
  const [postItsDay, setPostItsDay] = useState<string | null>(null);
  const online = useSyncExternalStore(subscribeNetwork, () => navigator.onLine, () => true);
  useEffect(() => {
    try {
      if (sessionStorage.getItem("lh-postits-day") === today) return;
      sessionStorage.setItem("lh-postits-day", today);
      const frame = requestAnimationFrame(() => setPostItsDay(today));
      return () => cancelAnimationFrame(frame);
    } catch { /* Animation is optional. */ }
  }, [today]);
  const data = shelf.today;
  const ownDeskReady = !readOnly && !!data;
  const actions = nextActions(data?.items ?? [], ownerId, viewing.id, drafts);
  const otherLanguageActions = rankedActions((data?.items ?? []).filter(item=>
    item.languageSkill && actions.get(item.subjectId)?.item.id!==item.id),ownerId,viewing.id,drafts);
  const prefetchId = actions.values().next().value?.item.lessonId;
  useEffect(() => {
    if (!prefetchId || shelf.offline) return;
    let cancelled = false;
    const run = () => {
      const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
      if (cancelled || document.hidden || connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? "")) return;
      void import("./lesson/prefetch").then(module => {
        if (!cancelled) module.prefetchLesson(ownerId, viewing.id, prefetchId);
      });
    };
    let idle = 0;
    const delay = window.setTimeout(() => {
      idle = window.requestIdleCallback ? window.requestIdleCallback(run) : window.setTimeout(run, 0);
    }, 4000);
    return () => { cancelled = true; clearTimeout(delay); if (window.cancelIdleCallback) window.cancelIdleCallback(idle); else clearTimeout(idle); };
  }, [prefetchId, ownerId, viewing.id, shelf.offline]);
  useEffect(() => {
    if (ownDeskReady) return rumAfterPaint("desk", rumNavigationStart("desk"));
  }, [ownDeskReady]);
  const animate = postItsDay === today;
  const activeSubjects = new Set(data?.items.filter(item => item.lessonId || item.speakingId).map(item => item.subjectId));
  const feedbackSubjects = new Set(data?.items.filter(item => item.hasFeedback).map(item => item.subjectId));
  const subjects = shelf.subjects ?? [];
  const spineBooks: SpineBook[] = subjects.map((subject) => ({
    id: subject.id, title: subject.title, hasFeedback: feedbackSubjects.has(subject.id), status: activeSubjects.has(subject.id) ? "đang học" : subject.status === "setup" ? "đang chuẩn bị" : "xem sổ",
    route: { view: "book", id: subject.id }, transition: `cover-${subject.id}`,
  }));
  // The cupboard doors open the two things that used to be desk drawers.
  const doors = [
    { label: "Bài đã học", onOpen: () => setDrawer("learned") },
    ...(!readOnly && selfId ? [{ label: "Cài đặt", onOpen: () => setDrawer("settings") }] : []),
  ];
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-8">
      {/* Entering the study: a greeting by the garden window. */}
      <section className="flex items-center gap-3 sm:gap-5">
        <DeskPet key={viewing.id ?? ownerId} enabled={data?.tutor?.enabled === true} />
        <div className="min-w-0">
          <h1 className="text-balance font-print text-[1.625rem] font-medium leading-tight sm:text-[2.25rem]">{data?.greeting.hello ?? (readOnly ? `Bàn của ${viewedName}` : `Chào ${name}.`)}</h1>
          {data?.greeting.cheer && <p className="mt-1.5 text-pretty font-hand text-lg leading-snug text-accent sm:text-xl">{data.greeting.cheer}</p>}
          {viewing.learners.length > 1 && (
            <label className="mt-3 inline-flex items-center gap-2 text-sm text-muted">Xem bàn của
              <select value={viewing.id ?? ""} onChange={(event) => { window.dispatchEvent(new Event("lh:profile-change")); viewing.set(event.target.value || null); }} className="min-h-11 rounded-md border border-rule bg-paper px-2 py-1 text-ink-paper">
                {viewing.learners.map((item) => (
                  <option key={item.id} value={item.relation === "self" ? "" : item.id}>{item.relation === "self" ? `${item.name} (tôi)` : item.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      </section>

      {(!online || shelf.offline) && <p role="status" className="rounded-sm bg-paper px-4 py-3 text-sm text-ink-paper shadow-page">
        Đang mất mạng. Kết nối lại để cập nhật bàn học.
      </p>}

      <div className="grid min-w-0 items-start gap-7 lg:grid-cols-[minmax(0,1fr)_21rem] lg:gap-8">
        <div className="min-w-0">
          <LubeckWindow clock={clock} onDarkness={setDarkness} waitingForDesk={!data && !shelf.error} className="relative z-[1] mx-auto max-w-[44rem]" />
          <section aria-label="Bàn học">
            <OakDesk lamp={darkness * 0.5} apron>
              <div className="flex min-w-0 items-end gap-2 sm:items-center sm:gap-4">
                <div className="min-w-0 flex-1">
                  <TodayBoard key={`${viewing.id ?? "self"}:${data?.study.day ?? today}`} learner={viewing.id} go={go} actions={actions}
                    onSnoozed={shelf.hideLesson} loading={!data && !shelf.error}
                    preparing={data?.preparing ?? []}
                    summaries={data?.assignmentSummaries ?? []}
                    otherLanguageActions={otherLanguageActions}
                    animate={animate}
                    loadError={shelf.error} reload={shelf.load} />
                </div>
                <SeasonItem place="desk" month={clock?.month} className="h-20 w-14 shrink-0 sm:h-[103px] sm:w-[84px]" />
              </div>
            </OakDesk>
          </section>
        </div>

        <Bookcase
          doors={doors}
          title={<h2 className="font-print text-2xl font-medium">Kệ sách</h2>}
        >
          {shelf.subjects === null
            ? <p role="status" className="px-2 pb-3 text-sm text-cabinet-ink">{shelf.error || "Đang mở kệ sách…"}</p>
            : <SpineShelves key={viewing.id ?? "self"} books={spineBooks} go={go}
                endDecoration={<SeasonItem place="shelf" month={clock?.month} />}
                onNew={canOpenNotebook && spineBooks.length ? onNewNotebook : null} />}
          {canOpenNotebook && shelf.subjects?.length === 0 && <button type="button" onClick={onNewNotebook}
            className={buttonClass("primary", "m-2 justify-self-start")}>Mở sổ</button>}
        </Bookcase>
      </div>
      {drawer === "learned" && <PaperDialog title="Bài đã học" labelId="drawer-learned" onClose={() => setDrawer(null)}>
        <Suspense fallback={<p role="status">Đang mở bài đã học…</p>}><LearnedLessons subjects={shelf.subjects ?? []} learner={viewing.id} go={(route) => { setDrawer(null); go(route); }} /></Suspense>
      </PaperDialog>}
      {drawer === "settings" && selfId && <PaperDialog title="Cài đặt" labelId="drawer-settings" onClose={() => setDrawer(null)}>
        <LazyProfileSettings learner={selfId} title="Về bạn" />
        <button type="button" className={buttonClass("secondary", "mt-4")} onClick={async event => { const button = event.currentTarget; try { if (!await workerMessage("clear")) throw new Error(); button.textContent = "Đã xoá cache"; } catch { button.textContent = "Chưa xoá được cache"; } }}>Xoá cache</button>
      </PaperDialog>}
      {!!shelf.subjects?.length && (
        <details className="mx-auto w-full max-w-3xl" onToggle={event => setShowProgress(event.currentTarget.open)}>
          <summary className="notebook-button notebook-secondary w-fit cursor-pointer">Tiến độ theo sổ</summary>
          {showProgress && <Suspense fallback={<p role="status">Đang mở tiến độ…</p>}><DeskProgress key={viewing.id ?? "self"} subjects={shelf.subjects} learner={viewing.id} go={go} /></Suspense>}
        </details>
      )}
      {/* A parent (or the admin) on someone else's shelf also gets their contact book. */}
      {readOnly && viewing.id && shelf.subjects && (
        <details className="mx-auto w-full max-w-3xl" onToggle={event => setShowContactBook(event.currentTarget.open)}>
          <summary className="notebook-button notebook-secondary w-fit cursor-pointer">Sổ liên lạc</summary>
          {showContactBook && <Suspense fallback={<p role="status">Đang mở sổ liên lạc…</p>}><ContactBook key={viewing.id} learner={viewing.id} name={viewedName} subjects={shelf.subjects} /></Suspense>}
        </details>
      )}
    </div>
  );
}
