"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { observeInp, startRumNavigation } from "./rum.ts";
import { findStaticTrack, isTrack, type TrackId } from "./model.ts";

export type NotebookTab = "bai" | "muc-luc" | "muc-tieu";
export type BookPage = "muc-luc" | "hom-nay" | "tien-do" | "cai-dat";
export type Route =
  | { view: "desk" }
  | { view: "shelf" }
  | { view: "admin" }
  | { view: "notebook"; track: TrackId; tab: NotebookTab; page?: string }
  | { view: "book"; id: string; page?: BookPage }
  | { view: "journey"; id: string }
  | { view: "speaking"; id: string; journey?: string }
  | { view: "practice-speaking"; id: string }
  | { view: "lesson"; id: string; correction?: true; journey?: string };

const tabs: NotebookTab[] = ["bai", "muc-luc", "muc-tieu"];

export function parseRoute(search: string): Route {
  const params = new URLSearchParams(search);
  const scenario = params.get("tinhHuong");
  const journey = scenario && /^jour_[a-f0-9]{20}$/.test(scenario) ? scenario : undefined;
  const v2=params.get("bai2");
  if (v2 && /^les_[0-9a-f]{20}$/.test(v2)) return {
    view:"lesson",id:v2,...(params.get("xem")==="sua" && {correction:true}),...(journey && {journey}),
  };
  const speaking = params.get("noi");
  if (speaking && /^la_[0-9a-f]{20}$/.test(speaking)) return { view:"speaking",id:speaking,...(journey && {journey}) };
  if (journey) return {view:"journey",id:journey};
  const practice = params.get("luyenNoi");
  if (practice && /^sub_[0-9a-f]{20}$/.test(practice)) return { view: "practice-speaking", id: practice };
  const legacyLesson = params.get("lesson");
  if (legacyLesson) {
    const track = findStaticTrack(legacyLesson);
    if (track) return { view: "notebook", track, tab: "bai", page: legacyLesson };
  }
  const track = params.get("so");
  if (isTrack(track)) {
    const tab = params.get("tab") as NotebookTab | null;
    return { view: "notebook", track, tab: tab && tabs.includes(tab) ? tab : "bai", page: params.get("bai") ?? undefined };
  }
  const subject = params.get("sach");
  if (subject && /^sub_[0-9a-f]{20}$/.test(subject)) {
    const page = params.get("trang");
    return { view: "book", id: subject, page: page === "muc-luc" || page === "tien-do" || page === "cai-dat" ? page : "hom-nay" };
  }
  const page = params.get("trang");
  if (page === "tu-sach") return { view: "shelf" };
  if (page === "quan-tri") return { view: "admin" };
  return { view: "desk" };
}

export function routeHref(route: Route) {
  const params = new URLSearchParams();
  if (route.view === "lesson") {
    params.set("bai2", route.id);
    if (route.correction) params.set("xem", "sua");
  }
  if (route.view === "journey") params.set("tinhHuong",route.id);
  if ((route.view === "lesson" || route.view === "speaking") && route.journey) params.set("tinhHuong",route.journey);
  if (route.view === "shelf") params.set("trang", "tu-sach");
  if (route.view === "admin") params.set("trang", "quan-tri");
  if (route.view === "speaking") params.set("noi", route.id);
  if (route.view === "practice-speaking") params.set("luyenNoi", route.id);
  if (route.view === "book") {
    params.set("sach", route.id);
    if (route.page && route.page !== "hom-nay") params.set("trang", route.page);
  }
  if (route.view === "notebook") {
    params.set("so", route.track);
    if (route.tab !== "bai") params.set("tab", route.tab);
    if (route.page) params.set("bai", route.page);
  }
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/** Which physical action a navigation looks like; drives the CSS view transitions in globals.css. */
function transitionKind(from: Route, to: Route): "open" | "close" | "turn" | "fade" {
  if (from.view === "desk" && (to.view === "book" || to.view === "lesson")) return "open";
  if ((from.view === "book" || from.view === "lesson") && to.view === "desk") return "close";
  if ((from.view === "book" || from.view === "lesson") && (to.view === "book" || to.view === "lesson")) return "turn";
  if (to.view === "notebook" && (from.view !== "notebook" || from.track !== to.track)) return "open";
  if (from.view === "notebook" && to.view !== "notebook") return "close";
  if (from.view === "notebook" && to.view === "notebook" && (from.tab !== to.tab || from.page !== to.page)) return "turn";
  return "fade";
}

type RouteTransition = { finished: Promise<void>; skipTransition: () => void };
type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => RouteTransition };
type StudyOrigin = { route:Route; scroll:number; href:string|null };
const isStudy = (route:Route) => route.view==="lesson" || route.view==="speaking" || route.view==="practice-speaking";

const deskRoute: Route = { view: "desk" };
const isRoom = (route: Route) => route.view === "desk" || route.view === "shelf" || route.view === "notebook";

/** Address-bar routing inside the signed-in page, so lessons can be resumed and shared. */
export function useRoute(viewingLearner: boolean) {
  useEffect(() => observeInp(), []);
  const [matched, setRoute] = useState<Route | null>(null);
  const [studyOrigin,setStudyOrigin] = useState<Route>();
  const [bookReturnTo, setBookReturnTo] = useState<Route>();
  const route = matched ?? deskRoute;
  const current = useRef(route);
  const origin = useRef<StudyOrigin | null>(null);
  const bookOrigin = useRef<StudyOrigin | null>(null);
  const restore = useRef<(StudyOrigin & { priorFocus?: Element | null }) | null>(null);
  const transition = useRef<RouteTransition | null>(null);
  const navigation = useRef(0);
  useLayoutEffect(() => {
    current.current = route;
  }, [route]);

  useEffect(() => {
    const sync = (event?: PopStateEvent) => {
      const next = parseRoute(window.location.search);
      if (next.view === "book" && window.history.state?.lhBookOrigin) {
        bookOrigin.current = window.history.state.lhBookOrigin;
      }
      if (event) {
        markNavigation(next);
        if (next.view !== "book" && !isStudy(next) && bookOrigin.current) {
          if (routeHref(next) === routeHref(bookOrigin.current.route)) restore.current = bookOrigin.current;
          bookOrigin.current = null;
        }
      }
      if (event && !isStudy(next) && origin.current) {
        if (routeHref(next)===routeHref(origin.current.route)) restore.current=origin.current;
        origin.current=null;
        setStudyOrigin(undefined);
      }
      if (event && isStudy(next)) {
        origin.current = event.state?.lhStudyOrigin ?? null;
        setStudyOrigin(origin.current?.route);
      }
      // Only the pending restore remembers this node. Keep DOM references out of history.
      if (event && restore.current) restore.current = { ...restore.current, priorFocus: document.activeElement };
      setBookReturnTo(bookOrigin.current?.route);
      setRoute(next);
    };
    sync();
    const backOrForward = (event: PopStateEvent) => {
      navigation.current++;
      transition.current?.skipTransition();
      flushSync(() => sync(event));
    };
    window.addEventListener("popstate", backOrForward);
    return () => window.removeEventListener("popstate", backOrForward);
  }, []);

  const go = useCallback((next: Route) => {
    const revision = ++navigation.current;
    transition.current?.skipTransition();
    if (next.view === "lesson") performance.mark("f3:go");
    markNavigation(next);
    const href = routeHref(next);
    if (isStudy(current.current) && !isStudy(next) && origin.current && window.history.state?.lhStudyOrigin &&
      href === routeHref(origin.current.route)) {
      window.history.back();
      return;
    }
    if (current.current.view === "book" && !isStudy(next) && bookOrigin.current && window.history.state?.lhBookOrigin &&
      href === routeHref(bookOrigin.current.route)) {
      window.history.back();
      return;
    }
    if (next.view === "book" && (current.current.view === "shelf" || current.current.view === "desk")) {
      bookOrigin.current = { route: current.current, scroll: window.scrollY, href };
    } else if (next.view !== "book" && !isStudy(next) && bookOrigin.current) {
      if (href === routeHref(bookOrigin.current.route)) restore.current = bookOrigin.current;
      bookOrigin.current = null;
    }
    if (isStudy(next) && !isStudy(current.current)) {
      origin.current={route:current.current,scroll:window.scrollY,href:document.activeElement?.closest("a")?.getAttribute("href") ?? href};
    } else if (!isStudy(next) && origin.current) {
      if (href===routeHref(origin.current.route)) restore.current=origin.current;
      origin.current=null;
    }
    if (href !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      const state = isStudy(next) && !isStudy(current.current) ? { lhStudyOrigin: origin.current } :
        next.view === "book" && (current.current.view === "desk" || current.current.view === "shelf") ? { lhBookOrigin: bookOrigin.current } : {};
      window.history.pushState(state, "", href);
    }
    const update = () => {
      if (revision !== navigation.current) return;
      flushSync(() => {
        setStudyOrigin(isStudy(next) ? origin.current?.route : undefined);
        setBookReturnTo(bookOrigin.current?.route);
        setRoute(next);
      });
      if (!restore.current) window.scrollTo({ top: 0 });
    };
    const doc = document as ViewTransitionDocument;
    // View transitions retain pixels from the previous screen while the next context is checked.
    const revalidates = isRoom(current.current) || isRoom(next) ||
      viewingLearner && (current.current.view === "book" || next.view === "book");
    if (revalidates || (next.view === "lesson" && document.documentElement.dataset.prefetchedLesson === next.id) || !doc.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      update();
      return;
    }
    const root = document.documentElement;
    root.dataset.vt = transitionKind(current.current, next);
    const running = doc.startViewTransition(update);
    transition.current = running;
    void running.finished.catch(() => {}).finally(() => {
      if (transition.current !== running) return;
      transition.current = null;
      delete root.dataset.vt;
    });
  }, [viewingLearner]);

  const replace = useCallback((next: Route) => {
    window.history.replaceState(window.history.state, "", routeHref(next));
    setRoute(next);
  }, []);

  useEffect(()=>{
    const saved = restore.current;
    if (!saved) return;
    restore.current=null;
    let restored=false;
    // A header button may stay focused across Back. Activating it again need not fire focusin.
    let inherited = saved.priorFocus;
    const input = new AbortController();
    if (inherited && inherited === document.activeElement && inherited !== document.body) {
      const interacted = () => { inherited = null; };
      for (const type of ["pointerdown", "keydown", "click", "blur"]) {
        inherited.addEventListener(type, interacted, { capture: true, signal: input.signal });
      }
    }
    const hasNewFocus = (target?: Element | null) => {
      const active = document.activeElement;
      return active && active !== inherited && active !== document.body && active !== document.documentElement && active !== target;
    };
    const apply = () => {
      if (restored) return;
      const link = saved.href ? document.querySelector<HTMLAnchorElement>("main a[href="+CSS.escape(saved.href)+"]") : null;
      const closedMenu = link?.closest("details.lh-shelf-more:not([open])");
      const target = closedMenu ? closedMenu.querySelector("summary") : link;
      if (saved.href && !target?.getClientRects().length) return;
      restored=true;
      stopWatching();
      if (hasNewFocus(target)) return;
      window.scrollTo({top:saved.scroll});
      if (target) target.focus({preventScroll:true});
    };
    const observer = new MutationObserver(apply);
    const stopWatching = () => { observer.disconnect(); input.abort(); };
    observer.observe(document.querySelector("main") ?? document.body,{childList:true,subtree:true,attributes:true,attributeFilter:["open"]});
    const frame = requestAnimationFrame(apply);
    const timer = window.setTimeout(()=>{
      if (!restored && !hasNewFocus()) window.scrollTo({top:saved.scroll});
      stopWatching();
    },3000);
    return ()=>{ cancelAnimationFrame(frame); clearTimeout(timer); stopWatching(); };
  },[route]);

  return { route, go, replace, ready: matched !== null, studyOrigin, bookReturnTo };
}

function markNavigation(route: Route) {
  startRumNavigation(route.view === "desk" ? "desk" : route.view === "lesson" ? "first_question" : undefined);
}
