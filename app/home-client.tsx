"use client";

import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { changeOfflineProfile } from "./hub/offline-client";
import { SketchIcon } from "./hub/sketch-icons";
import { ProfileControls } from "../components/profile-controls";
import { Beam, HouseLogo } from "../components/notebook/house";
import { cx } from "../components/notebook/paper";
import { Desk } from "./hub/desk";
import type { Drafts } from "./hub/lesson-page";

import { StudyMeter } from "./hub/study-meter";
import type { StudyDay } from "../lib/study-sql";
import { useStudyClock } from "./hub/use-study-clock";
import { RouteLink } from "./hub/ui";
import { useDaily } from "./hub/use-daily";
import { routeHref, useRoute, type Route } from "./hub/use-route";
import { bookForLegacy } from "./hub/legacy-route";

import { useShelf } from "./hub/use-shelf";
import { isTrack, trackInfo } from "./hub/model";

const NewNotebookDialog = lazy(() => import("./hub/new-notebook").then(module => ({ default: module.NewNotebookDialog })));
const AuthControls = lazy(() => import("../components/auth-controls"));
const NotebookView = lazy(() => import("./hub/notebook-view").then(module => ({ default: module.NotebookView })));
const LessonReader = lazy(() => import("./hub/lesson-v2/reader").then(module => ({ default: module.LessonReader })));
const SubjectView = lazy(() => import("./hub/subject-view").then(module => ({ default: module.SubjectView })));
const SpeakingBriefing = lazy(() => import("./hub/speaking").then(module => ({ default: module.SpeakingBriefing })));
const AdminView = lazy(() => import("./hub/pages").then(module => ({ default: module.AdminView })));

export default function Home({ userId, userEmail, userName, userRole,profileMode=false,profileAvatar="" }: { userId: string; userEmail: string; userName: string; userRole: string;profileMode?:boolean;profileAvatar?:string }) {
  const isAdmin = userRole === "admin";
  const ReadyLessonReader = typeof window !== "undefined" && window.__lhLessonReader ? window.__lhLessonReader : LessonReader;
  useEffect(() => { if (profileMode && !localStorage.getItem("lh-offline-profile")) void changeOfflineProfile(userId).catch(() => {}); }, [profileMode, userId]);
  const { route: requested, go, ready: routeReady, studyOrigin } = useRoute();
  // Only the admin page reads /api/daily, for the backup status.
  const daily = useDaily(requested.view === "admin");
  // Whose shelf the desk shows: the signed-in account, or (guardian/admin) another learner, read-only.
  const [viewingId, setViewingId] = useState<string | null>(null);
  const shelf = useShelf(viewingId, requested.view === "desk", routeReady && (requested.view === "desk" || requested.view === "notebook"), userId);
  // An old notebook address shows the same notebook's book; the address bar follows without adding history.
  const route = bookForLegacy(requested, shelf.subjects) ?? requested;
  useEffect(() => {
    if (route !== requested && route.view === "book") window.history.replaceState({}, "", routeHref(route));
  }, [route, requested]);
  const [newNotebook, setNewNotebook] = useState(false);
  const viewedRole = viewingId ? shelf.learners.find((item) => item.id === viewingId)?.role : shelf.self?.role;
  // Children study in notebooks a guardian opens for them; adults, guardians and admins may open one.
  // Everyone opens notebooks on their own shelf (children included); on another shelf, an adult who manages it.
  const canOpenNotebook = viewingId === null || viewedRole !== undefined || shelf.self?.role !== "child";
  const canEditNotebook = viewingId === null ? shelf.self?.role !== "child" && !!shelf.self : canOpenNotebook;
  const [draftValues, setDraftValues] = useState<Record<string, string>>({});
  const drafts: Drafts = {
    values: draftValues,
    set: useCallback((key: string, value: string | undefined) => setDraftValues((current) => {
      const next = { ...current };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    }), []),
  };
  const unsaved = Object.keys(draftValues).length > 0;

  // Drafts survive moving between notebooks; only leaving the site asks first.
  useEffect(() => {
    function leave(event: BeforeUnloadEvent) {
      if (!unsaved) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", leave);
    return () => window.removeEventListener("beforeunload", leave);
  }, [unsaved]);

  // Time with a notebook open counts as study time; nothing has to be logged by hand.
  const [lessonClock,setLessonClock]=useState<{id:string;subjectId:string;study:StudyDay}|null>(null);
  const onLessonLoaded=useCallback((id:string,subjectId:string,study:StudyDay)=>setLessonClock({id,subjectId,study}),[]);
  const onLessonClosed = useCallback((id: string) => {
    setLessonClock(current => current?.id === id ? null : current);
  }, []);
  const deskStudy = route.view === "desk";
  const clock = useStudyClock(
    viewingId === null && route.view === "lesson" && lessonClock?.id === route.id
      ? lessonClock.subjectId
      : route.view === "notebook" ? route.track : route.view === "book" && viewingId === null ? route.id : null,
    routeReady && !deskStudy && route.view !== "admin" && route.view !== "lesson" && route.view !== "speaking" && route.view !== "practice-speaking",
    deskStudy && viewingId === null ? shelf.today?.study : undefined,
    deskStudy && viewingId === null ? shelf.load : undefined,
    route.view === "lesson" && lessonClock?.id === route.id ? lessonClock.study : undefined,
  );
  const labelFor = (key: string) => (isTrack(key) ? trackInfo(key).title : shelf.subjects?.find((item) => item.id === key)?.title ?? "Sổ khác");

  const name = userName.trim() || userEmail.split("@")[0];
  const nav: { route: Route; label: string; icon: "house" | "key"; on: boolean }[] = [
    { route: { view: "desk" }, label: "Bàn học", icon: "house", on: route.view !== "admin" },
    ...(isAdmin ? [{ route: { view: "admin" } as Route, label: "Quản trị", icon: "key" as const, on: route.view === "admin" }] : []),
  ];

  return (
    <div className="min-h-dvh">
      {/* Oak plank ceiling with a beam: the top of the study. */}
      <header className="sticky top-0 z-20 text-oak-ink" style={{ viewTransitionName: "site-header" }}>
        <div className="bg-oak bg-oak-dark!">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center gap-4 px-4 sm:px-6">
          <RouteLink route={{ view: "desk" }} go={go} aria-label="Bàn học" className="flex items-center gap-2.5 rounded-md">
            <HouseLogo className="size-11 drop-shadow-[0_1px_1px_rgb(0_0_0/0.35)]" />
            <span className="hidden leading-none sm:grid">
              <span className="font-print text-xl font-medium">Phòng học cả nhà</span>
            </span>
          </RouteLink>
          {nav.length >= 2 && <nav aria-label="Điều hướng chính" className="ml-4 hidden gap-1 lg:flex">
            {nav.map((item) => (
              <RouteLink key={item.label} route={item.route} go={go} aria-current={item.on ? "page" : undefined} className={cx("rounded-full px-4 py-2 text-sm", item.on ? "bg-paper/85 font-semibold text-accent-paper shadow-[0_1px_2px_rgb(40_24_8/0.25)]" : "hover:bg-paper/40")}>
                {item.label}
              </RouteLink>
            ))}
          </nav>}
          <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-3">
            {route.view !== "admin" && <StudyMeter clock={clock} labelFor={labelFor} />}
            {profileMode ? <ProfileControls name={name} manage={isAdmin} initialAvatar={profileAvatar} settingsLearner={userId} /> : <Suspense fallback={null}><AuthControls name={name} email={userEmail} /></Suspense>}
          </div>
        </div>
        </div>
        <Beam />
      </header>

      <main data-age={shelf.learners.find(l => viewingId ? l.id === viewingId : l.relation === "self")?.role} className={cx("px-4 pt-6 sm:px-6 lg:pb-16 lg:pt-8", nav.length >= 2 ? "pb-32" : "pb-8")}>
        {routeReady && route.view === "desk" && (
          <Desk
            name={name}
            ownerId={userId}
            go={go}
            shelf={shelf}
            drafts={draftValues}
            viewing={{ learners: shelf.learners, id: viewingId, set: setViewingId }}
            canOpenNotebook={canOpenNotebook}
            onNewNotebook={() => setNewNotebook(true)}
          />
        )}
        <Suspense fallback={<p role="status">Đang mở sổ…</p>}>
          {route.view==="lesson"&&<ReadyLessonReader key={JSON.stringify([userId, viewingId, route.id, route.correction])} id={route.id} ownerId={userId} correction={route.correction} learner={viewingId}  drafts={drafts} go={go} returnTo={studyOrigin} onLoaded={onLessonLoaded} onClosed={onLessonClosed}/>}
          {route.view === "book" && <SubjectView ownerId={userId} drafts={draftValues} id={route.id} page={route.page} shelf={shelf} canEdit={canEditNotebook} canDelete={canOpenNotebook} canManage={isAdmin} go={go} />}
          {route.view === "speaking" && <SpeakingBriefing key={JSON.stringify([viewingId,route.id])} id={route.id} learner={viewingId} go={go} returnTo={studyOrigin} />}
          {route.view === "practice-speaking" && <SpeakingBriefing key={JSON.stringify([viewingId,"topic",route.id])} id={route.id} learner={viewingId} topic go={go} returnTo={studyOrigin} />}
          {route.view === "notebook" && <NotebookView track={route.track} tab={route.tab} pageId={route.page} go={go} />}
        </Suspense>
        {route.view === "admin" && (isAdmin ? <Suspense fallback={<p role="status">Đang mở Quản trị…</p>}><AdminView daily={daily} profileMode={profileMode} /></Suspense> : <p className="mx-auto max-w-4xl text-muted">Trang này chỉ dành cho quản trị viên.</p>)}
      </main>

      {nav.length >= 2 && <nav aria-label="Điều hướng chính" style={{ viewTransitionName: "site-nav" }} className="bg-oak fixed inset-x-0 bottom-0 z-20 flex justify-around border-t-4 border-oak-dark px-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-2 text-oak-ink shadow-[0_-6px_12px_-6px_rgb(40_24_8/0.4)] lg:hidden">
        {nav.map(({ route: target, label, icon, on }) => (
          <RouteLink key={label} route={target} go={go} aria-current={on ? "page" : undefined} className={cx("grid min-h-12 min-w-20 justify-items-center gap-0.5 rounded-md px-3 py-1 text-xs", on ? "bg-paper/85 font-semibold text-accent-paper" : "opacity-80")}>
            <SketchIcon name={icon} size={20} />
            {label}
          </RouteLink>
        ))}
      </nav>}

      {newNotebook && <Suspense fallback={<p role="status">Đang mở…</p>}>
        <NewNotebookDialog
          shelf={shelf}
          forName={viewingId ? shelf.learners.find((item) => item.id === viewingId)?.name ?? null : null}
          onClose={() => setNewNotebook(false)}
          onCreated={(subject) => {
            setNewNotebook(false);
            if (viewingId) return;
            go({ view: "book", id: subject.id });
          }}
        />
      </Suspense>}
    </div>
  );
}
