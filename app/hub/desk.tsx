"use client";

import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { LubeckWindow, useSkyClock } from "./lubeck/window";
import { TutorPet } from "./lesson/tutor-pet";
import { nextActions } from "./next-action";
import { TodayBoard } from "./today-board";
import { rumAfterPaint, rumNavigationStart } from "./rum";
import { NotebookBadge, notebookLanguage } from "./notebook-glance";
import type { LearnerSummary } from "../../lib/learners/list";
import type { ShelfApi } from "./use-shelf";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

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
  if (!enabled) return null;
  return <div className="lh-desk-companion"><TutorPet size="desk" state={greeting ? "greet" : "idle"} /></div>;
}

export type Viewing = {
  learners: LearnerSummary[];
  /** The learner whose shelf is shown; null = the signed-in account. */
  id: string | null;
  set: (id: string | null) => void;
};

export function Desk({ name, ownerId, go, shelf, shelfOnly, drafts, viewing, canOpenNotebook, onNewNotebook }: {
  ownerId: string;
  name: string;
  go: (route: Route) => void;
  shelf: ShelfApi;
  shelfOnly: boolean;
  drafts: Record<string, string>;
  viewing: Viewing;
  canOpenNotebook: boolean;
  onNewNotebook: () => void;
}) {
  // Looking at a child's (guardian) or anyone's (admin) shelf is read-only; their own notes stay private.
  const readOnly = viewing.id !== null;
  // The date, the hour and the greeting are the learner's own; sun, moon and weather are Lübeck's.
  const clock = useSkyClock();
  const [showContactBook, setShowContactBook] = useState(false);
  const viewedName = readOnly ? viewing.learners.find((item) => item.id === viewing.id)?.name ?? "" : "";
  const online = useSyncExternalStore(subscribeNetwork, () => navigator.onLine, () => true);
  const data = shelf.today;
  const ownDeskReady = !shelfOnly && !readOnly && !!data;
  const actions = nextActions(data?.items ?? [], ownerId, viewing.id, drafts);
  const prefetchId = actions.values().next().value?.item.lessonId;
  useEffect(() => {
    if (shelfOnly || !prefetchId || shelf.offline) return;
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
  }, [prefetchId, ownerId, viewing.id, shelf.offline, shelfOnly]);
  useEffect(() => {
    if (ownDeskReady) return rumAfterPaint("desk", rumNavigationStart("desk"));
  }, [ownDeskReady]);
  const subjects = shelf.subjects ?? [];
  return (
    <div>
      <h1 className="sr-only">{shelfOnly ? "Tủ sách" : "Bàn học"}</h1>
      {((shelfOnly && canOpenNotebook) || viewing.learners.length > 1) && <div className="lh-room-actions">
        {viewing.learners.length > 1 && <label className="inline-flex items-center gap-2 text-sm text-muted">
          <span className="sr-only">Chọn sổ của người học</span>
          <select value={viewing.id ?? ""} onChange={(event) => { window.dispatchEvent(new Event("lh:profile-change")); viewing.set(event.target.value || null); }} className="min-h-11 rounded-md border border-rule bg-paper px-2 py-1 text-ink-paper">
            {viewing.learners.map((item) =>
              <option key={item.id} value={item.relation === "self" ? "" : item.id}>{item.relation === "self" ? `${item.name} (tôi)` : item.name}</option>)}
          </select>
        </label>}
        {shelfOnly && canOpenNotebook && <button type="button" onClick={onNewNotebook}
          className={buttonClass("primary", "lh-cta")}><span aria-hidden="true">+</span> Sổ mới</button>}
      </div>}

      {(!online || shelf.offline) && <p role="status" className="rounded-sm bg-paper px-4 py-3 text-sm text-ink-paper shadow-page">
        Đang mất mạng.
      </p>}

      {shelfOnly ? <section aria-label={`Sổ của ${readOnly ? viewedName : name}`}>
        {shelf.subjects === null ? <p role="status">{shelf.error || "Đang tải…"}</p> :
          subjects.length === 0 ? <p>Chưa có sổ.</p> :
          <ul className="lh-panel lh-list lh-oak-shelf">
            {subjects.map(subject => {
              const type = notebookLanguage(subject) ? "Ngôn ngữ" : subject.learningPurpose === "knowledge" ? "Kiến thức" : "";
              const detail = [type, subject.level, subject.status === "paused" ? "Tạm dừng" : subject.status === "setup" ? "Đang chuẩn bị" : ""].filter(Boolean).join(" · ");
              return <li key={subject.id} className="lh-row">
                <RouteLink route={{view:"book",id:subject.id}} go={go} aria-label={`Mở sổ ${subject.title}`} aria-describedby={detail ? `shelf-detail-${subject.id}` : undefined} className="lh-row-main">
                  <NotebookBadge title={subject.title} subject={subject} />
                  <span><strong>{subject.title}</strong>{detail && <small id={`shelf-detail-${subject.id}`}>{detail}</small>}</span>
                  <span className="lh-row-next ml-auto" aria-hidden="true">›</span>
                </RouteLink>
              </li>;
            })}
          </ul>}
      </section> : <div className="lh-spread">
        <TodayBoard go={go} actions={actions} subjects={subjects}
          loading={!data && !shelf.error} preparing={data?.preparing ?? []} summaries={data?.assignmentSummaries}
          loadError={shelf.error} reload={shelf.load} />
        <figure className="lh-window-figure" role="img" aria-label={clock ? `Cửa sổ Lübeck, tháng ${clock.month}` : "Cửa sổ Lübeck"}>
          <div className="lh-scene">
            <LubeckWindow clock={clock} waitingForDesk={!data && !shelf.error} />
            <DeskPet key={viewing.id ?? ownerId} enabled={data?.tutor?.enabled === true} />
          </div>
        </figure>
      </div>}
      {/* A parent (or the admin) on someone else's shelf also gets their contact book. */}
      {readOnly && viewing.id && shelf.subjects && (
        <details className="w-full" onToggle={event => setShowContactBook(event.currentTarget.open)}>
          <summary className="lh-text-button w-fit cursor-pointer">Sổ liên lạc</summary>
          {showContactBook && <Suspense fallback={<p role="status">Đang mở sổ liên lạc…</p>}><ContactBook key={viewing.id} learner={viewing.id} name={viewedName} subjects={shelf.subjects} /></Suspense>}
        </details>
      )}
    </div>
  );
}
