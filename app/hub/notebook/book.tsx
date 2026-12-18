"use client";


import { useRef, useSyncExternalStore, type ReactNode } from "react";
import { OakDesk } from "../../../components/notebook/house";
import { MiniCover, RuledPage } from "../../../components/notebook/paper";
import { RouteLink } from "../ui";
import type { BookPage, NotebookTab, Route } from "../use-route";
import { coverTransition, type TrackId } from "../model";
import { LubeckWindow, useSkyClock } from "../lubeck/window";
import { words } from "../words";
import { SketchIcon } from "../sketch-icons";

const tabs = [
  { page: "hom-nay", label: "Hôm nay", color: "bg-postit-mint" },
  { page: "muc-luc", label: words.place.contents, color: "bg-postit-yellow" },
  { page: "tien-do", label: "Tiến độ", color: "bg-postit-rose" },
] as const;

type BookNavigation = { id: string; page: BookPage | "lesson" } | { track: TrackId; tab: NotebookTab };
const legacyTabs = [
  { page: "muc-luc", label: words.place.contents, color: "bg-postit-yellow" },
  { page: "bai", label: "Bài học", color: "bg-postit-mint" },
] as const;

const notebookDate = new Intl.DateTimeFormat("vi-VN", {
  weekday: "long", day: "numeric", month: "long", timeZone: "Europe/Berlin",
});

export function lessonReturnRoute(id: string, origin?: Route): Route {
  return origin ?? { view: "book", id, page: "hom-nay" };
}

export function Book({ title, go, children, day, paged = false, focusedLesson = false, compactNotebook = false, readerLayout = false, returnTo, ...current }: {
  title: string; go: (route: Route) => void; children: ReactNode; paged?: boolean; focusedLesson?: boolean; compactNotebook?: boolean; returnTo?: Route; day?: string; readerLayout?: boolean;
} & BookNavigation) {
  const closeDrag = useRef<{ id: number; x: number; y: number } | null>(null);
  const legacy = "track" in current;
  const settings: Route = legacy
    ? { view: "notebook", track: current.track, tab: "muc-tieu" }
    : { view: "book", id: current.id, page: "cai-dat" };
  const links = legacy
    ? legacyTabs.map(tab => ({ ...tab, route: { view: "notebook", track: current.track, tab: tab.page } as const }))
    : tabs.map(tab => ({ ...tab, route: { view: "book", id: current.id, page: tab.page } as const }));
  const active = legacy ? current.tab : current.page;
  const reading = active === "lesson";
  const close = !legacy && reading ? lessonReturnRoute(current.id, returnTo) : returnTo ?? { view: "desk" };
  const flat = compactNotebook || (!legacy && reading);
  const surface = (
    <>
    {!readerLayout && <div className={(flat ? "lh-book-bar" : "flex items-center justify-between gap-3 bg-oak-dark/35 text-oak-ink") + (focusedLesson ? " touch-pan-x" : "")}
      onPointerDown={event => {
        if (!focusedLesson || event.pointerType !== "touch" || !event.isPrimary || (event.target as Element).closest("a, button")) return;
        closeDrag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerUp={event => {
        const start = closeDrag.current;
        if (!start || start.id !== event.pointerId) return;
        closeDrag.current = null;
        const down = event.clientY - start.y;
        if (down >= 64 && down > Math.abs(event.clientX - start.x) * 1.5) go(close);
      }}
      onPointerCancel={() => { closeDrag.current = null; }}>
      <RouteLink route={close} go={go} className={compactNotebook ? "lh-text-button lh-editorial-back" : flat ? "lh-text-button" : "notebook-button notebook-ghost notebook-wood"}>
        <SketchIcon name={compactNotebook ? "chevron" : "closeBook"} size={compactNotebook ? 16 : 24} />{close.view==="journey" ? "Về tình huống" : compactNotebook ? (close.view==="book" ? "Về sổ" : close.view === "shelf" ? "Tủ sách" : "Bàn học") : words.action.close}
      </RouteLink>
      {compactNotebook && day && <time className="lh-book-date" dateTime={day}>
        {notebookDate.format(new Date(day + "T12:00:00Z"))}
      </time>}
      {!legacy && !flat && <span aria-hidden="true" style={{ viewTransitionName: `cover-${current.id}` }}><MiniCover className="w-8" /></span>}
      {legacy && <h1 className="truncate rounded-sm bg-oak-dark px-2 font-print text-2xl" style={{ viewTransitionName: coverTransition[current.track] }}>{title}</h1>}
      {!compactNotebook && <RouteLink route={settings} go={go} aria-label={words.place.settings}
        aria-current={active === "cai-dat" || active === "muc-tieu" ? "page" : undefined} className={flat ? "lh-text-button" : "notebook-button notebook-wood"}><SketchIcon name="settings" /></RouteLink>}
    </div>}
    <div style={{ viewTransitionName: "book" }} className={`grid min-w-0 items-start gap-y-1 ${focusedLesson || compactNotebook ? "" : "sm:grid-cols-[minmax(0,1fr)_6rem]"}`}>
      {!focusedLesson && !compactNotebook && <nav aria-label="Trang trong sổ" className="flex flex-wrap items-center gap-1 sm:col-start-2 sm:row-start-1 sm:mt-9 sm:flex-col sm:items-stretch">
        {links.map(tab => <RouteLink key={tab.page} route={tab.route} go={go}
          aria-current={active === tab.page ? "page" : undefined}
          className={`inline-flex min-h-11 items-center justify-center rounded-sm px-3 font-hand text-lg text-postit-ink hover:underline aria-[current=page]:underline ${tab.color}`}>{tab.label}</RouteLink>)}
      </nav>}
      {legacy || reading || paged
        ? <div className={`min-w-0 sm:col-start-1 sm:row-start-1${compactNotebook ? " lh-notebook-workspace" : ""}`}>{children}</div>
        : <RuledPage className="min-h-[26rem] shadow-page sm:col-start-1 sm:row-start-1">
          <h1 className="mb-4 break-words font-print text-4xl leading-tight">{title}</h1>
          {children}
        </RuledPage>}
    </div>
    </>
  );
  return <div className={flat ? (reading ? "lh-reader-shell" : "lh-book-shell") : "mx-auto w-full max-w-5xl"}>
    {!legacy && !compactNotebook && active === "hom-nay" && <div className="mx-auto hidden max-w-3xl overflow-hidden rounded-t-sm xl:block">
      <WindowStrip />
    </div>}
    {flat ? surface : <OakDesk>{surface}</OakDesk>}
  </div>;
}

const wideScreen = () => window.matchMedia("(min-width: 80rem)");
function subscribeWidth(update: () => void) {
  const media = wideScreen();
  media.addEventListener("change", update);
  return () => media.removeEventListener("change", update);
}

function WindowStrip() {
  const visible = useSyncExternalStore(subscribeWidth, () => wideScreen().matches, () => false);
  return visible ? <WindowScene /> : null;
}

function WindowScene() {
  const clock = useSkyClock();
  return <div className="h-20 overflow-hidden [&>svg]:-translate-y-18"><LubeckWindow clock={clock} /></div>;
}
