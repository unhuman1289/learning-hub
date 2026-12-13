"use client";

import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { LubeckWindow, useSkyClock } from "./lubeck/window";
import { TutorPet } from "./lesson/tutor-pet";
import { DeskCharts } from "./desk-charts";
import { berlinDay } from "../../lib/daily-policy";
import { rumAfterPaint, rumNavigationStart } from "./rum";
import { NotebookBadge } from "./notebook-glance";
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
  if (!enabled) return null;
  return <div className="lh-desk-companion"><TutorPet size="desk" state="idle" /></div>;
}

export type Viewing = {
  learners: LearnerSummary[];
  /** The learner whose shelf is shown; null = the signed-in account. */
  id: string | null;
  set: (id: string | null) => void;
};

export function Desk({ name, ownerId, go, shelf, shelfOnly, viewing, canOpenNotebook, onNewNotebook }: {
  ownerId: string;
  name: string;
  go: (route: Route) => void;
  shelf: ShelfApi;
  shelfOnly: boolean;
  viewing: Viewing;
  canOpenNotebook: boolean;
  onNewNotebook: () => void;
}) {
  // Looking at a child's (guardian) or anyone's (admin) shelf is read-only; their own notes stay private.
  const readOnly = viewing.id !== null;
  // The window follows the learner's clock for lighting and Lübeck for weather.
  const clock = useSkyClock();
  const viewedName = readOnly ? viewing.learners.find((item) => item.id === viewing.id)?.name ?? "" : "";
  const online = useSyncExternalStore(subscribeNetwork, () => navigator.onLine, () => true);
  const data = shelf.today;
  const ownDeskReady = !shelfOnly && !readOnly && !!data;
  const staleDay = !!data?.study && data.study.day !== berlinDay(new Date());
  const reload = shelf.load;
  useEffect(() => {
    if (staleDay && online) void reload();
  }, [staleDay, online, reload]);
  useEffect(() => {
    if (ownDeskReady) return rumAfterPaint("desk", rumNavigationStart("desk"));
  }, [ownDeskReady]);
  const subjects = shelf.subjects ?? [];
  return (
    <div className={shelfOnly ? "lh-shelf-view" : "lh-desk-view"}>
      <h1 className="lh-room-title">{shelfOnly ? "Tủ sách" : "Bàn học"}</h1>
      {((shelfOnly && canOpenNotebook) || viewing.learners.length > 1 || (readOnly && shelf.error)) && <div className="lh-room-actions">
        {viewing.learners.length > 1 && <label className="inline-flex items-center gap-2 text-sm text-muted">
          <span className="sr-only">Chọn sổ của người học</span>
          <select value={viewing.id ?? ""} onChange={(event) => { window.dispatchEvent(new Event("lh:profile-change")); viewing.set(event.target.value || null); }} className="min-h-11 rounded-md border border-rule bg-paper px-2 py-1 text-ink-paper">
            {viewing.learners.map((item) =>
              <option key={item.id} value={item.relation === "self" ? "" : item.id}>{item.relation === "self" ? `${item.name} (tôi)` : item.name}</option>)}
          </select>
        </label>}
        {readOnly && shelf.error && viewing.learners.length === 0 && <button type="button" className="lh-text-button"
          onClick={() => viewing.set(null)}>Xem bàn học cá nhân</button>}
        {shelfOnly && canOpenNotebook && <button type="button" onClick={onNewNotebook}
          className={buttonClass("primary", "lh-cta")}><span aria-hidden="true">+</span> Sổ mới</button>}
      </div>}

      {!online && <p role="status" className="rounded-sm bg-paper px-4 py-3 text-sm text-ink-paper shadow-page">
        Đang mất mạng.
      </p>}

      {shelfOnly ? <section aria-label={shelf.subjects ? `Sổ của ${readOnly ? viewedName : name}` : "Sổ học"}>
        {shelf.subjects === null ? <p role="status">{shelf.error || "Đang tải…"}</p> :
          subjects.length === 0 ? <p>Chưa có sổ.</p> :
          <ul className="lh-panel lh-list lh-oak-shelf lh-shelf-rows">
            {subjects.map(subject => {
              const detail = [subject.level, subject.status === "paused" ? "Tạm dừng" : subject.status === "setup" ? "Đang chuẩn bị" : subject.level ? "" : "Đang học"].filter(Boolean).join(" · ");
              return <li key={subject.id} className="lh-row">
                <RouteLink route={{view:"book",id:subject.id}} go={go} aria-label={`Mở sổ ${subject.title}`} aria-describedby={detail ? `shelf-detail-${subject.id}` : undefined} className="lh-row-main">
                  <NotebookBadge title={subject.title} subject={subject} />
                  <span><strong>{subject.title}</strong>{detail && <small id={`shelf-detail-${subject.id}`}>{detail}</small>}</span>
                </RouteLink>
                <details name="lh-shelf-menu" className="lh-shelf-more">
                  <summary aria-label={`Thao tác với sổ ${subject.title}`}><span aria-hidden="true">⋯</span></summary>
                  <div>
                    <RouteLink route={{ view: "book", id: subject.id, page: "muc-luc" }} go={go}>Mục lục</RouteLink>
                    <RouteLink route={{ view: "book", id: subject.id, page: "tien-do" }} go={go}>Tiến độ</RouteLink>
                  </div>
                </details>
              </li>;
            })}
          </ul>}
      </section> : <div className="lh-desk-home">
        <figure className="lh-window-figure" aria-hidden="true">
          <div className="lh-scene">
            <LubeckWindow clock={clock} waitingForDesk={!data && !shelf.error} />
            <DeskPet key={viewing.id ?? ownerId} enabled={data?.tutor?.enabled === true} />
          </div>
          <figcaption>Lübeck</figcaption>
        </figure>
        {shelf.error && <p role="status" className="lh-desk-notice">
          {shelf.error} <button className="lh-text-button" onClick={() => void reload()}>Thử lại</button>
        </p>}
        {staleDay && <p role="status" className="lh-desk-notice">Chưa có số liệu cho ngày mới ở Berlin.</p>}
        <DeskCharts study={staleDay ? undefined : data?.study} progress={staleDay ? undefined : data?.desk}
          readOnly={readOnly} loading={!data && !shelf.error} />
      </div>}
      {/* A parent (or the admin) on someone else's shelf also gets their contact book. */}
      {shelfOnly && readOnly && viewing.id && shelf.subjects && (
        <ContactDetails key={viewing.id} learner={viewing.id} name={viewedName} subjects={shelf.subjects} />
      )}
    </div>
  );
}

function ContactDetails({ learner, name, subjects }: { learner: string; name: string; subjects: NonNullable<ShelfApi["subjects"]> }) {
  const [open, setOpen] = useState(false);
  return <details className="w-full" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="lh-text-button w-fit cursor-pointer">Sổ liên lạc</summary>
    {open && <Suspense fallback={<p role="status">Đang mở sổ liên lạc…</p>}>
      <ContactBook learner={learner} name={name} subjects={subjects} />
    </Suspense>}
  </details>;
}
