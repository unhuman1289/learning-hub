"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TodayItem } from "../../../lib/today";
import type { readDailyNotebookPlan } from "../../../lib/ai-jobs/request-daily-plan";
import type { readLanguageDayPlan } from "../../../lib/ai-jobs/request-language-plan";
import type { NotebookLessonRow } from "../../../lib/lesson-v2/notebook-list";
import type { SubjectView } from "../../../lib/subjects/service";
import type { listRequests } from "../../../lib/requests/service";
import { apiJson } from "../api";
import { useLiveRefresh } from "../use-live-refresh";

export type BookLessons = {
  lessons: NotebookLessonRow[]; nextOffset: number | null; adaptive: boolean; day: string;
  nightly: Awaited<ReturnType<typeof readDailyNotebookPlan>>; initial: { status: string } | null; setup: boolean; setupState: 'pending' | 'error' | null;
  week?: { assigned: number; completed: number } | null;
  speakingNotebook?:boolean;
  speakingAvailable?:boolean;
};
type BookData = {
  today: TodayItem[]; subject: SubjectView; book: BookLessons; requests: Awaited<ReturnType<typeof listRequests>>;
  languagePlan: Awaited<ReturnType<typeof readLanguageDayPlan>>;
  canRequestDaily: boolean; dailyRequestBlocked: boolean; archiveRevision: string; learningDay: string; nextCutoff: string;
};

export type Plan = NonNullable<BookLessons["nightly"] | BookData["languagePlan"]>;
export type PlanStatus = { plan: Plan | null; learningDay: string; nextCutoff: string };
const isPending = (status?: string) => status === "queued" || status === "leased";

export function useBook(subjectId: string, learner: string | null) {
  const [data, setData] = useState<BookData | null>(null);
  const book = data?.book;
  const [submitted, setSubmitted] = useState<PlanStatus | null>(null);
  const [expiredDay, setExpiredDay] = useState("");
  const [slow, setSlow] = useState(false);
  const learningDay = data?.learningDay;
  const nextCutoff = data?.nextCutoff;
  const plan = learningDay && learningDay !== expiredDay
    ? (submitted?.learningDay === learningDay ? submitted.plan : data?.languagePlan ?? book?.nightly) ?? null : null;
  const isLanguage = data?.subject.learningPurpose === "language";
  const canPoll = !learner && (isLanguage || !!data?.canRequestDaily || !!data?.dailyRequestBlocked);
  const [error, setError] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const subjectUrl = "/api/subjects/" + subjectId;
  const params = learner ? "&learner=" + encodeURIComponent(learner) : "";
  const refresh = useCallback(async () => {
    inFlight.current?.abort();
    const request = new AbortController();
    inFlight.current = request;
    try {
      const next = await apiJson<BookData>(subjectUrl + "?view=book" + params, { signal: request.signal });
      if (request.signal.aborted) return;
      setData(next);
      // Receipts fetched with the notebook supersede a prior POST or poll, including
      // any nightly storage failure recorded after a lesson initially appeared ready.
      setSubmitted(previous => previous?.learningDay === next.learningDay &&
        !next.languagePlan && !next.book.nightly ? previous : null);
      setError(false);
    } catch {
      if (!request.signal.aborted) setError(true);
    }
  }, [params, subjectUrl]);

  useEffect(() => {
    const visible = () => { if (!document.hidden) void refresh(); };
    const lessonChanged = (event: Event) => {
      if ((event as CustomEvent<{ subjectId: string }>).detail?.subjectId === subjectId) void refresh();
    };
    const initial = requestAnimationFrame(() => void refresh());
    window.addEventListener("online", visible);
    window.addEventListener("lh:lesson-changed", lessonChanged);
    return () => {
      cancelAnimationFrame(initial);
      inFlight.current?.abort();
      window.removeEventListener("online", visible);
      window.removeEventListener("lh:lesson-changed", lessonChanged);
    };
  }, [refresh, subjectId]);

  const pending = isPending(plan?.status);
  useEffect(() => {
    if (!learningDay || !nextCutoff) return;
    const cutoff = Date.parse(nextCutoff);
    let checking = false;
    const check = () => {
      if (Date.now() < cutoff) return;
      setExpiredDay(learningDay);
      setSubmitted(null);
      setSlow(false);
      if (!document.hidden && !checking) {
        checking = true;
        void refresh().finally(()=>{ checking = false; });
      }
    };
    const visible = () => {
      if (document.hidden) return;
      if (Date.now() >= cutoff) check();
      else if (!pending) void refresh();
    };
    const timer = window.setTimeout(check, Math.max(0,cutoff-Date.now()));
    window.addEventListener("focus",check);
    document.addEventListener("visibilitychange",visible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus",check);
      document.removeEventListener("visibilitychange",visible);
    };
  },[learningDay,nextCutoff,pending,refresh]);

  useEffect(() => {
    if (!canPoll || !pending) return;
    const abort = new AbortController();
    const started = Date.now();
    let timer: number | undefined, delay = 5000;
    const check = async () => {
      if (document.hidden || abort.signal.aborted) return;
      if (Date.now() - started >= 600_000) { setSlow(true); return; }
      try {
        const status = await apiJson<PlanStatus>(subjectUrl + (isLanguage ? "/skill-plan" : "/daily-plan"),{signal:abort.signal});
        if (abort.signal.aborted) return;
        if (status.learningDay !== learningDay || !isPending(status.plan?.status)) {
          setSubmitted(status);
          await refresh();
          return;
        }
      } catch {
        if (abort.signal.aborted) return;
      }
      delay = Math.min(15000,delay+2500);
      timer = window.setTimeout(() => void check(),delay);
    };
    const visibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => void check(),delay);
    };
    visibility();
    document.addEventListener("visibilitychange",visibility);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange",visibility);
    };
  },[canPoll,pending,isLanguage,learningDay,subjectUrl,refresh]);

  useLiveRefresh(async () => {
    const status = await apiJson<Pick<BookLessons, "initial" | "nightly" | "setup" | "setupState">>(subjectUrl + "/lessons?view=status" + params);
    if (status.setup !== book?.setup || status.setupState !== book?.setupState ||
        status.initial?.status !== book?.initial?.status || status.nightly?.status !== book?.nightly?.status) await refresh();
  },book?.setupState === "pending" || (!canPoll && isPending(book?.nightly?.status)),5000);

  const acceptPlan = useCallback((status: PlanStatus) => {
    setSubmitted(status);
    setSlow(false);
    if (!isPending(status.plan?.status)) void refresh();
  },[refresh]);
  return { data, error, refresh, plan, acceptPlan, slow: slow && pending };
}
