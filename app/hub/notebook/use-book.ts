"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { WeeklyAiReferences } from "../../../lib/knowledge/weekly-ai-references";
import type { NotebookKnowledgeCoverage } from "../../../lib/knowledge/service";
import type { TodayItem } from "../../../lib/today";
import type { readDailyNotebookPlan } from "../../../lib/ai-jobs/request-daily-plan";
import type { readLanguageDayPlan } from "../../../lib/ai-jobs/request-language-plan";
import type { LocalFractionExercise } from "../../../lib/lesson-v2/local-fraction-review-question";
import type { NotebookLessonRow } from "../../../lib/lesson-v2/notebook-list";
import type { SubjectView } from "../../../lib/subjects/service";
import type { listRequests } from "../../../lib/requests/service";
import { apiJson } from "../api";
import { denyRoomAccess, onRoomDenied, roomAccessDenied } from "../room-access";
import { useLiveRefresh } from "../use-live-refresh";

export type BookLessons = {
  lessons: NotebookLessonRow[]; nextOffset: number | null; adaptive: boolean; day: string;
  nightly: Awaited<ReturnType<typeof readDailyNotebookPlan>>; initial: { status: string } | null; setup: boolean; setupState: 'pending' | 'error' | null;
  sourceHold?: string | null;
  knowledgeCoverage?: NotebookKnowledgeCoverage | null;
  weeklyAiReferences?: WeeklyAiReferences | null;
  week?: { assigned: number; completed: number } | null;
  speakingNotebook?:boolean;
  speakingAvailable?:boolean;
  localFractionReview?:LocalFractionExercise;
  transferReview?: {enabled:boolean; revision:string} | {personalSignInRequired:true};
};
export type BookData = {
  today: TodayItem[]; subject: SubjectView; book: BookLessons; requests: Awaited<ReturnType<typeof listRequests>>;
  languagePlan: Awaited<ReturnType<typeof readLanguageDayPlan>>;
  assignmentPlan?: Plan | null;
  goalWriter?: boolean;
  canRequestDaily: boolean; dailyRetryEnabled?: boolean; dailyRequestBlocked: boolean; archiveRevision: string; learningDay: string; nextCutoff: string;
};

export type Plan = NonNullable<BookLessons["nightly"] | BookData["languagePlan"]>;
export type PlanStatus = { plan: Plan | null; learningDay: string; nextCutoff: string };
const isPending = (status?: string) => status === "queued" || status === "leased" || status === "prepared";

export function useBook(subjectId: string, learner: string | null, ownerId: string) {
  // SubjectBook remounts this hook when the viewer, learner or notebook changes.
  const [data, setData] = useState<BookData | null>(null);
  const subjectRevision = useRef(-1);
  const book = data?.book;
  const [submitted, setSubmitted] = useState<PlanStatus | null>(null);
  const [expiredDay, setExpiredDay] = useState("");
  const [slowFor, setSlowFor] = useState("");
  const wait = useRef<{key:string; started:number} | null>(null);
  const learningDay = data?.learningDay;
  const nextCutoff = data?.nextCutoff;
  const plan = learningDay && learningDay !== expiredDay
    ? (submitted?.learningDay === learningDay ? submitted.plan : data?.assignmentPlan ?? data?.languagePlan ?? book?.nightly) ?? null : null;
  const isLanguage = !data?.goalWriter && data?.subject.learningPurpose === "language";
  const canPoll = !learner && (isLanguage || !!data?.canRequestDaily || !!data?.dailyRequestBlocked);
  const [error, setError] = useState<false | "load" | "access">(false);
  const inFlight = useRef<AbortController | null>(null);
  const subjectUrl = "/api/subjects/" + subjectId;
  const params = learner ? "&learner=" + encodeURIComponent(learner) : "";
  const clear = useCallback((failed: false | "load" | "access" = "load") => {
    inFlight.current?.abort();
    setData(null);
    setSubmitted(null);
    setError(failed);
  }, []);
  useLayoutEffect(() => {
    const denied = () => clear("access");
    const stopListening = onRoomDenied(ownerId, denied);
    const profileChange = (event: Event) => {
      if ((event as CustomEvent).detail !== ownerId) flushSync(denied);
    };
    const storageChange = (event: StorageEvent) => {
      if (event.key === "lh-offline-profile" && event.newValue !== ownerId) flushSync(denied);
    };
    window.addEventListener("lh:profile-change", profileChange);
    window.addEventListener("storage", storageChange);
    const offline = () => flushSync(() => clear());
    const suspend = () => flushSync(() => clear(false));
    window.addEventListener("offline", offline);
    window.addEventListener("pagehide", suspend);
    return () => {
      inFlight.current?.abort();
      stopListening();
      window.removeEventListener("lh:profile-change", profileChange);
      window.removeEventListener("storage", storageChange);
      window.removeEventListener("offline", offline);
      window.removeEventListener("pagehide", suspend);
    };
  }, [clear, ownerId]);
  const refresh = useCallback(async () => {
    if (learner) clear(false);
    else inFlight.current?.abort();
    const request = new AbortController();
    inFlight.current = request;
    try {
      const next = await readNotebookActionsData(subjectId, ownerId, learner, request.signal);
      if (request.signal.aborted) return;
      if (next.subject.revision < subjectRevision.current) {
        if (learner) clear();
        return;
      }
      subjectRevision.current = next.subject.revision;
      setData(next);
      // Receipts fetched with the notebook supersede a prior POST or poll, including
      // any nightly storage failure recorded after a lesson initially appeared ready.
      setSubmitted(previous => previous?.learningDay === next.learningDay &&
        ((!next.assignmentPlan && !next.languagePlan && !next.book.nightly) ||
          (previous.plan && 'replaces' in previous.plan && previous.plan.replaces === next.book.nightly?.id))
        ? previous : null);
      setError(false);
      return next;
    } catch {
      if (!request.signal.aborted) clear();
    }
  }, [clear, learner, ownerId, subjectId]);
  const acceptSubject = useCallback((saved: SubjectView) => {
    if (saved.id !== subjectId || saved.revision <= subjectRevision.current) return;
    subjectRevision.current = saved.revision;
    setData(current => current ? { ...current, subject: saved } : current);
  }, [subjectId]);

  useEffect(() => {
    const lessonChanged = (event: Event) => {
      if ((event as CustomEvent<{ subjectId: string }>).detail?.subjectId === subjectId) void refresh();
    };
    const initial = requestAnimationFrame(() => void refresh());
    window.addEventListener("lh:lesson-changed", lessonChanged);
    return () => {
      cancelAnimationFrame(initial);
      inFlight.current?.abort();
      window.removeEventListener("lh:lesson-changed", lessonChanged);
    };
  }, [refresh, subjectId]);

  const pending = isPending(plan?.status);
  const polling = canPoll && pending;
  const waitKey = polling ? JSON.stringify([learningDay, isLanguage, plan?.id]) : "";
  useEffect(() => {
    const revalidate = () => {
      if (document.hidden) return;
      // Hide stale content synchronously. Coalesce only signals in the same
      // turn. Revocation, profile change and unmount must cancel this read.
      flushSync(() => clear(false));
      const queued = new AbortController();
      inFlight.current = queued;
      queueMicrotask(() => {
        if (!queued.signal.aborted && !document.hidden) void refresh();
      });
    };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) revalidate(); };
    window.addEventListener("focus", revalidate);
    window.addEventListener("online", revalidate);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("online", revalidate);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [clear, refresh]);
  useEffect(() => {
    if (learner || !learningDay || !nextCutoff) return;
    const cutoff = Date.parse(nextCutoff);
    const check = () => {
      if (Date.now() < cutoff) return;
      setExpiredDay(learningDay);
      setSubmitted(null);
      setSlowFor("");
      if (!document.hidden) void refresh();
    };
    const timer = window.setTimeout(check, Math.max(0,cutoff-Date.now()));
    return () => window.clearTimeout(timer);
  },[learner,learningDay,nextCutoff,refresh]);

  useEffect(() => {
    if (!polling) return;
    const abort = new AbortController();
    // Only the clock survives a book recheck, never its readable content.
    const started = wait.current?.key === waitKey ? wait.current.started : Date.now();
    wait.current = {key:waitKey,started};
    let timer: number | undefined, delay = 5000;
    let checking = false, settled = false, lastCheck = -Infinity;
    const check = async (onReturn = false) => {
      if (document.hidden || abort.signal.aborted || checking || settled || Date.now() >= Date.parse(nextCutoff ?? "")) return;
      const current = Date.now();
      const slow = current - started >= 600_000;
      if (slow) {
        setSlowFor(waitKey);
        if (!onReturn) return;
      }
      if (onReturn && current - lastCheck < 1000) {
        if (!slow) {
          window.clearTimeout(timer);
          timer = window.setTimeout(() => void check(),delay);
        }
        return;
      }
      checking = true;
      lastCheck = current;
      window.clearTimeout(timer);
      try {
        const status = await apiJson<PlanStatus>(subjectUrl + (isLanguage ? "/skill-plan" : "/daily-plan"),{signal:abort.signal});
        if (abort.signal.aborted) return;
        if (status.learningDay !== learningDay || !isPending(status.plan?.status)) {
          settled = true;
          setSubmitted(status);
          await refresh();
          return;
        }
      } catch {
        if (abort.signal.aborted) return;
      } finally {
        checking = false;
      }
      if (slow || document.hidden) return;
      delay = Math.min(15000,delay+2500);
      timer = window.setTimeout(() => void check(),delay);
    };
    const onReturn = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void check(true);
    };
    if (!document.hidden) {
      if (Date.now() - started >= 600_000) void check(true);
      else timer = window.setTimeout(() => void check(),delay);
    }
    document.addEventListener("visibilitychange",onReturn);
    window.addEventListener("focus",onReturn);
    window.addEventListener("online",onReturn);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",onReturn);
      window.removeEventListener("focus",onReturn);
      window.removeEventListener("online",onReturn);
    };
  },[polling,waitKey,isLanguage,learningDay,nextCutoff,subjectUrl,refresh]);

  useLiveRefresh(async () => {
    const status = await apiJson<Pick<BookLessons, "initial" | "nightly" | "setup" | "setupState" | "sourceHold">>(subjectUrl + "/lessons?view=status" + params);
    if (status.setup !== book?.setup || status.setupState !== book?.setupState || status.sourceHold !== book?.sourceHold ||
        status.initial?.status !== book?.initial?.status || status.nightly?.status !== book?.nightly?.status) await refresh();
  },book?.setupState === "pending" || (!canPoll && isPending(book?.nightly?.status)),5000);

  const acceptPlan = useCallback((status: PlanStatus) => {
    setSubmitted(status);
    setSlowFor("");
    if (!isPending(status.plan?.status)) void refresh();
  },[refresh]);
  return { data, error, refresh, plan, acceptPlan, acceptSubject, slow: !!waitKey && slowFor === waitKey };
}

/** Both notebook entry points require the same viewer and a fresh, authorized book response. */
export async function readNotebookActionsData(subjectId: string, ownerId: string, learner: string | null, signal?: AbortSignal) {
  const query = new URLSearchParams({view:"book", ...(learner ? {learner} : {})});
  const response = await fetch(`/api/subjects/${subjectId}?${query}`, {
    cache: "no-store", signal, headers: { "X-LH-Profile": ownerId },
  });
  signal?.throwIfAborted();
  if (roomAccessDenied(response, ownerId)) {
    denyRoomAccess(ownerId);
    throw new Error("Chưa xác nhận được quyền mở sổ.");
  }
  if (!response.ok || response.headers.has("X-LH-Offline")) throw new Error("Chưa mở được sổ.");
  const data = await response.json() as BookData;
  signal?.throwIfAborted();
  if (data.subject.id !== subjectId || !data.book) throw new Error("Chưa xác nhận được sổ.");
  return data;
}
