"use client";

import { words } from "./words";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { LubeckWindow, useSkyClock } from "./lubeck/window";
import { workerMessage } from "./offline-client";
import { LazyProfileSettings } from "./profile-settings-loader";
import { PaperDialog } from "./paper-dialog";
import { TutorPet } from "./lesson/tutor-pet";
import { nextActions } from "./next-action";
import { TodayBoard } from "./today-board";
import { rumAfterPaint, rumNavigationStart } from "./rum";
import { NotebookBadge, notebookLanguage, weekLabel } from "./notebook-glance";
import { berlinKey } from "./model";
import type { LearnerSummary } from "../../lib/learners/list";
import type { ShelfApi } from "./use-shelf";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

const deskDate = new Intl.DateTimeFormat("vi", { weekday: "long", day: "2-digit", month: "long", timeZone: "Europe/Berlin" });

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
  const [showProgress, setShowProgress] = useState(false);
  const [showContactBook, setShowContactBook] = useState(false);
  const [drawer, setDrawer] = useState<"learned" | "settings" | null>(null);
  const selfId = viewing.learners.find((item) => item.relation === "self")?.id;
  const viewedName = readOnly ? viewing.learners.find((item) => item.id === viewing.id)?.name ?? "" : "";
  const today = berlinKey(new Date());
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
  const day = data?.study.day ?? today;
  return (
    <div>
      <header className="lh-hero">
        <p className="lh-kicker">{shelfOnly ? words.place.brand : deskDate.format(new Date(day + "T12:00:00Z"))}</p>
        <h1 className="lh-title">{shelfOnly ? "Tủ sách" : readOnly ? `Bàn của ${viewedName}` : "Bàn học"}</h1>
        <p>{shelfOnly ? "Mở một sổ hoặc tạo sổ từ mục tiêu mới." : "Một chỗ xem bài chờ và tiến độ của từng sổ."}</p>
          {viewing.learners.length > 1 && (
            <label className="mt-3 inline-flex items-center gap-2 text-sm text-muted">Xem bàn của
              <select value={viewing.id ?? ""} onChange={(event) => { window.dispatchEvent(new Event("lh:profile-change")); viewing.set(event.target.value || null); }} className="min-h-11 rounded-md border border-rule bg-paper px-2 py-1 text-ink-paper">
                {viewing.learners.map((item) => (
                  <option key={item.id} value={item.relation === "self" ? "" : item.id}>{item.relation === "self" ? `${item.name} (tôi)` : item.name}</option>
                ))}
              </select>
            </label>
          )}
      </header>

      {(!online || shelf.offline) && <p role="status" className="rounded-sm bg-paper px-4 py-3 text-sm text-ink-paper shadow-page">
        Đang mất mạng. Kết nối lại để cập nhật bàn học.
      </p>}

      {shelfOnly ? <section aria-labelledby="shelf-heading">
        <div className="lh-section-top">
          <h2 id="shelf-heading">Sổ của {readOnly ? viewedName : name}</h2>
          {canOpenNotebook && <button type="button" onClick={onNewNotebook}
            className={buttonClass("primary", "lh-cta")}><span aria-hidden="true">+</span> Tạo sổ mới</button>}
        </div>
        {shelf.subjects === null ? <p role="status">{shelf.error || "Đang mở tủ sách…"}</p> :
          subjects.length === 0 ? <p>Chưa có sổ trong tủ sách.</p> :
          <ul className="lh-panel lh-list">
            {subjects.map(subject => {
              const type = notebookLanguage(subject) ? "Sổ ngôn ngữ" : subject.learningPurpose === "knowledge" ? "Sổ kiến thức" : "";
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
        <TodayBoard go={go} actions={actions} subjects={subjects} week={weekLabel(day)}
          loading={!data && !shelf.error} speakingReady={!readOnly && data?.speakingReady === true && !shelf.offline} preparing={data?.preparing ?? []} summaries={data?.assignmentSummaries}
          loadError={shelf.error} reload={shelf.load} />
        <figure>
          <div className="lh-scene">
            <LubeckWindow clock={clock} waitingForDesk={!data && !shelf.error} />
            <DeskPet key={viewing.id ?? ownerId} enabled={data?.tutor?.enabled === true} />
          </div>
          {clock && <figcaption className="lh-scene-caption">Tháng {clock.month} ở Lübeck</figcaption>}
        </figure>
      </div>}
      <div className="lh-utility">
        <button type="button" className="lh-text-button" onClick={() => setDrawer("learned")}>Bài đã học</button>
        {!readOnly && selfId && <button type="button" className="lh-text-button" onClick={() => setDrawer("settings")}>Cài đặt</button>}
      </div>
      {drawer === "learned" && <PaperDialog title="Bài đã học" labelId="drawer-learned" onClose={() => setDrawer(null)}>
        <Suspense fallback={<p role="status">Đang mở bài đã học…</p>}><LearnedLessons subjects={shelf.subjects ?? []} learner={viewing.id} go={(route) => { setDrawer(null); go(route); }} /></Suspense>
      </PaperDialog>}
      {drawer === "settings" && selfId && <PaperDialog title="Cài đặt" labelId="drawer-settings" onClose={() => setDrawer(null)}>
        <LazyProfileSettings learner={selfId} title="Về bạn" />
        <button type="button" className={buttonClass("secondary", "mt-4")} onClick={async event => { const button = event.currentTarget; try { if (!await workerMessage("clear")) throw new Error(); button.textContent = "Đã xoá cache"; } catch { button.textContent = "Chưa xoá được cache"; } }}>Xoá cache</button>
      </PaperDialog>}
      {!!shelf.subjects?.length && (
        <details className="w-full" onToggle={event => setShowProgress(event.currentTarget.open)}>
          <summary className="lh-text-button w-fit cursor-pointer">Tiến độ theo sổ</summary>
          {showProgress && <Suspense fallback={<p role="status">Đang mở tiến độ…</p>}><DeskProgress key={viewing.id ?? "self"} subjects={shelf.subjects} learner={viewing.id} go={go} /></Suspense>}
        </details>
      )}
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
