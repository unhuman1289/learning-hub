"use client";

import { relayCompletion } from "./hub/lesson/completion-events";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { changeOfflineProfile } from "./hub/offline-client";
import { SketchIcon } from "./hub/sketch-icons";
import { ProfileControls } from "../components/profile-controls";
import { cx } from "../components/notebook/paper";
import { Desk } from "./hub/desk";
import type { Drafts } from "./hub/lesson-page";

import { StudyMeter } from "./hub/study-meter";
import type { StudyDay } from "../lib/study-sql";
import { useStudyClock } from "./hub/use-study-clock";
import { RouteLink } from "./hub/ui";
import { useDaily } from "./hub/use-daily";
import { useRoute, type Route } from "./hub/use-route";
import { bookForLegacy } from "./hub/legacy-route";

import { useShelf } from "./hub/use-shelf";
import { isTrack, trackInfo } from "./hub/model";
import { words } from "./hub/words";
import "./hub/study-room.css";

const NewNotebookDialog = lazy(() => import("./hub/new-notebook").then(module => ({ default: module.NewNotebookDialog })));
const AuthControls = lazy(() => import("../components/auth-controls"));
const NotebookView = lazy(() => import("./hub/notebook-view").then(module => ({ default: module.NotebookView })));
const LessonReader = lazy(() => import("./hub/lesson-v2/reader").then(module => ({ default: module.LessonReader })));
const SubjectView = lazy(() => import("./hub/subject-view").then(module => ({ default: module.SubjectView })));
const JourneyPage = lazy(() => import("./hub/journey").then(module => ({ default: module.JourneyPage })));
const SpeakingBriefing = lazy(() => import("./hub/speaking").then(module => ({ default: module.SpeakingBriefing })));
const AdminView = lazy(() => import("./hub/pages").then(module => ({ default: module.AdminView })));

export default function Home({ userId, userEmail, userName, userRole,profileMode=false,profileAvatar="" }: { userId: string; userEmail: string; userName: string; userRole: string;profileMode?:boolean;profileAvatar?:string }) {
  const isAdmin = userRole === "admin";
  const ReadyLessonReader = typeof window !== "undefined" && window.__lhLessonReader ? window.__lhLessonReader : LessonReader;
  useEffect(() => { if (profileMode && !localStorage.getItem("lh-offline-profile")) void changeOfflineProfile(userId).catch(() => {}); }, [profileMode, userId]);
  // Whose shelf the desk shows: the signed-in account, or (guardian/admin) another learner, read-only.
  const [viewingId, setViewingId] = useState<string | null>(null);
  useEffect(() => {
    const relay = (event: StorageEvent) => relayCompletion(event, viewingId ?? userId);
    window.addEventListener("storage", relay);
    return () => window.removeEventListener("storage", relay);
  }, [viewingId, userId]);
  const { route: requested, go, replace, ready: routeReady, studyOrigin, bookReturnTo } = useRoute(viewingId !== null);
  // Only the admin page reads /api/daily, for the backup status.
  const daily = useDaily(requested.view === "admin");
  const room = requested.view === "desk" || requested.view === "shelf";
  const shelf = useShelf(viewingId, requested, routeReady && (room || requested.view === "notebook"), userId);
  // An old notebook address shows the same notebook's book; the address bar follows without adding history.
  const route = bookForLegacy(requested, shelf.subjects) ?? requested;
  useEffect(() => {
    if (route !== requested && route.view === "book") replace(route);
  }, [replace, route, requested]);
  const canOpenNotebook = viewingId === null ? !!shelf.self : shelf.learners.some(item => item.id === viewingId);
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

  // Loading a lesson only supplies today’s totals. Readers separately signal a live attempt.
  const [lessonClock,setLessonClock]=useState<{id:string;subjectId:string;study:StudyDay}|null>(null);
  const onLessonLoaded=useCallback((id:string,subjectId:string,study:StudyDay)=>setLessonClock({id,subjectId,study}),[]);
  const onLessonClosed = useCallback((id: string) => {
    setLessonClock(current => current?.id === id ? null : current);
  }, []);
  const [studyAttempt,setStudyAttempt]=useState<{key:string;subjectId:string}|null>(null);
  const onStudyAttempt=useCallback((key:string,subjectId:string|null)=>{
    setStudyAttempt(current=>subjectId ? current?.key === key && current.subjectId === subjectId
      ? current : {key,subjectId} : current?.key === key ? null : current);
  },[]);
  const attemptKey = route.view === "lesson" ? "lesson:" + route.id
    : route.view === "speaking" ? "speaking:" + route.id
      : route.view === "practice-speaking" ? "practice-speaking:" + route.id : null;
  const deskStudy = room;
  const clock = useStudyClock(
    userId,
    viewingId === null && studyAttempt && studyAttempt.key === attemptKey ? studyAttempt.subjectId : null,
    routeReady && !deskStudy && route.view !== "admin" && route.view !== "lesson" && route.view !== "speaking" && route.view !== "practice-speaking",
    deskStudy && viewingId === null ? shelf.today?.study : undefined,
    deskStudy && viewingId === null ? shelf.load : undefined,
    route.view === "lesson" && lessonClock?.id === route.id ? lessonClock.study : undefined,
  );
  const lessonTarget = route.view === "lesson" && lessonClock?.id === route.id && (!room || shelf.today) ? clock : undefined;
  const labelFor = (key: string) => (isTrack(key) ? trackInfo(key).title : shelf.subjects?.find((item) => item.id === key)?.title ?? "Sổ khác");

  const name = userName.trim() || userEmail.split("@")[0];
  const nav: { route: Route; label: string; icon: "house" | "learn"; on: boolean }[] = [
    { route: { view: "desk" }, label: "Bàn học", icon: "house", on: route.view === "desk" },
    { route: { view: "shelf" }, label: "Tủ sách", icon: "learn", on: route.view === "shelf" || route.view === "book" },
  ];

  const dockVisible = routeReady && (room || route.view === "admin") && !(shelf.creating && canOpenNotebook);

  return (
    <div className={cx("lh-study-room", room && "lh-oak-room", route.view === "book" && "lh-editorial-room")}>
      {route.view !== "book" && <header className="lh-mast lh-width" style={{ viewTransitionName: "site-header" }}>
        <RouteLink route={{ view: "desk" }} go={go} aria-label={"Nhà Học · " + words.place.desk} className="lh-brand lh-brand-glass">
          <SketchIcon name="house" size={16} /><span>Nhà Học</span>
        </RouteLink>
        <div className="lh-mast-tools">
          {route.view !== "admin" && route.view !== "desk" && route.view !== "lesson" && (!room || shelf.today) && <StudyMeter clock={clock} labelFor={labelFor} />}
          {isAdmin && <RouteLink route={{view:"admin"}} go={go} aria-label="Quản trị" title="Quản trị"
            aria-current={route.view === "admin" ? "page" : undefined} className="lh-text-button"><SketchIcon name="key" size={18} /></RouteLink>}
          {profileMode ? <ProfileControls name={name} manage={isAdmin} initialAvatar={profileAvatar} settingsLearner={userId} studyClock={lessonTarget} /> : <Suspense fallback={null}><AuthControls name={name} email={userEmail} studyClock={lessonTarget} /></Suspense>}
        </div>
      </header>}

      <main className={cx("lh-width lh-main", dockVisible && "lh-main-with-dock")}>
        {routeReady && room && (
          <Desk
            shelfOnly={route.view === "shelf"}
            name={name}
            ownerId={userId}
            go={go}
            shelf={shelf}
            viewing={{ learners: shelf.learners, id: viewingId, set: setViewingId }}
            canOpenNotebook={canOpenNotebook}
            onNewNotebook={shelf.openCreate}
          />
        )}
        <Suspense fallback={<p role="status">Đang mở sổ…</p>}>
          {route.view==="lesson"&&<ReadyLessonReader key={JSON.stringify([userId, viewingId, route.id, route.correction])} id={route.id} ownerId={userId} correction={route.correction} learner={viewingId}  drafts={drafts} go={go} returnTo={route.journey ? {view:"journey",id:route.journey} : studyOrigin} onLoaded={onLessonLoaded} onClosed={onLessonClosed} onStudyAttempt={onStudyAttempt}/>}
          {route.view === "journey" && <JourneyPage key={JSON.stringify([viewingId,route.id])} id={route.id} learner={viewingId} go={go} />}
          {route.view === "book" && <SubjectView ownerId={userId} drafts={draftValues} id={route.id} page={route.page} shelf={shelf} canUseMemory={!profileMode || !isAdmin} go={go} returnTo={bookReturnTo} />}
          {route.view === "speaking" && <SpeakingBriefing key={JSON.stringify([userId,viewingId,route.id])} id={route.id} learner={viewingId} profileId={userId} onStudyAttempt={onStudyAttempt} go={go} returnTo={route.journey ? {view:"journey",id:route.journey} : studyOrigin} />}
          {route.view === "practice-speaking" && <SpeakingBriefing key={JSON.stringify([userId,viewingId,"topic",route.id])} id={route.id} learner={viewingId} profileId={userId} topic onStudyAttempt={onStudyAttempt} go={go} returnTo={studyOrigin} />}
          {route.view === "notebook" && (route.page || shelf.subjects
            ? <NotebookView track={route.track} tab={route.tab} pageId={route.page} go={go} />
            : <p role="status">{shelf.error || "Đang mở sổ…"}</p>)}
        </Suspense>
        {route.view === "admin" && (isAdmin ? <Suspense fallback={<p role="status">Đang mở Quản trị…</p>}><AdminView daily={daily} profileMode={profileMode} /></Suspense> : <p className="mx-auto max-w-4xl text-muted">Trang này chỉ dành cho quản trị viên.</p>)}
      </main>

      {dockVisible && <nav aria-label="Điều hướng chính" className="lh-glass-dock">
        {nav.map(({ route: target, label, icon, on }) => (
          <RouteLink key={label} route={target} go={go} aria-current={on ? "page" : undefined} className="flex min-h-11 items-center gap-1.5 rounded-full px-3 text-sm">
            <SketchIcon name={icon} size={15} />
            {label}
          </RouteLink>
        ))}
      </nav>}

      {shelf.creating && <Suspense fallback={<p role="status">Đang mở…</p>}>
        <NewNotebookDialog
          shelf={shelf}
          forName={viewingId ? shelf.learners.find((item) => item.id === viewingId)?.name ?? null : null}
          onClose={shelf.closeCreate}
          onCreated={(subject) => {
            shelf.closeCreate();
            if (viewingId) return;
            go({ view: "book", id: subject.id });
          }}
        />
      </Suspense>}
    </div>
  );
}
