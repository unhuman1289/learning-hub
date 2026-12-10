"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TodayItem } from "../../../lib/today";
import type { readDailyNotebookPlan } from "../../../lib/ai-jobs/request-daily-plan";
import type { readLanguageDayPlan } from "../../../lib/ai-jobs/request-language-plan";
import type { NotebookLessonRow } from "../../../lib/lesson-v2/notebook-list";
import type { SubjectView } from "../../../lib/subjects/service";
import type { listRequests } from "../../../lib/requests/service";
import type { ListeningCompetencyState } from "../../../lib/subjects/listening-competency";
import { apiJson } from "../api";
import { useLiveRefresh } from "../use-live-refresh";

export type BookLessons = {
  lessons: NotebookLessonRow[]; nextOffset: number | null; adaptive: boolean; day: string;
  nightly: Awaited<ReturnType<typeof readDailyNotebookPlan>>; initial: { status: string } | null; setup: boolean; setupState: 'pending' | 'error' | null;
  sourceHold?: string | null;
  week?: { assigned: number; completed: number } | null;
  speakingNotebook?:boolean;
  speakingAvailable?:boolean;
};
type BookData = {
  today: TodayItem[]; subject: SubjectView; book: BookLessons; requests: Awaited<ReturnType<typeof listRequests>>;
  languagePlan: Awaited<ReturnType<typeof readLanguageDayPlan>>;
  assignmentPlan?: Plan | null;
  goalWriter?: boolean;
  listeningCompetency?: ListeningCompetencyState;
  canRequestDaily: boolean; dailyRequestBlocked: boolean; archiveRevision: string; learningDay: string; nextCutoff: string;
};

export type Plan = NonNullable<BookLessons["nightly"] | BookData["languagePlan"]>;
export type PlanStatus = { plan: Plan | null; learningDay: string; nextCutoff: string };
const isPending = (status?: string) => status === "queued" || status === "leased" || status === "prepared";

export function useBook(subjectId: string, learner: string | null) {
  // SubjectBook remounts this hook when the viewer, learner or notebook changes.
  const [data, setData] = useState<BookData | null>(null);
  const subjectRevision = useRef(-1);
  const book = data?.book;
  const [submitted, setSubmitted] = useState<PlanStatus | null>(null);
  const [expiredDay, setExpiredDay] = useState("");
  const [slow, setSlow] = useState(false);
  const learningDay = data?.learningDay;
  const nextCutoff = data?.nextCutoff;
  const plan = learningDay && learningDay !== expiredDay
    ? (submitted?.learningDay === learningDay ? submitted.plan : data?.assignmentPlan ?? data?.languagePlan ?? book?.nightly) ?? null : null;
  const isLanguage = !data?.goalWriter && data?.subject.learningPurpose === "language";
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
      if (request.signal.aborted || next.subject.id !== subjectId || next.subject.revision < subjectRevision.current) return;
      subjectRevision.current = next.subject.revision;
      setData(next);
      // Receipts fetched with the notebook supersede a prior POST or poll, including
      // any nightly storage failure recorded after a lesson initially appeared ready.
      setSubmitted(previous => previous?.learningDay === next.learningDay &&
        !next.assignmentPlan && !next.languagePlan && !next.book.nightly ? previous : null);
      setError(false);
    } catch {
      if (!request.signal.aborted) setError(true);
    }
  }, [params, subjectId, subjectUrl]);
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
  useEffect(() => {
    if (!learningDay || !nextCutoff) {
      const reconnect = () => { if (!document.hidden) void refresh(); };
      window.addEventListener("online",reconnect);
      return () => window.removeEventListener("online",reconnect);
    }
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
      else if (!polling) void refresh();
    };
    const timer = window.setTimeout(check, Math.max(0,cutoff-Date.now()));
    window.addEventListener("focus",check);
    window.addEventListener("online",visible);
    document.addEventListener("visibilitychange",visible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus",check);
      window.removeEventListener("online",visible);
      document.removeEventListener("visibilitychange",visible);
    };
  },[learningDay,nextCutoff,polling,refresh]);

  useEffect(() => {
    if (!polling) return;
    const abort = new AbortController();
    const started = Date.now();
    let timer: number | undefined, delay = 5000;
    let checking = false, settled = false, lastCheck = -Infinity;
    const check = async (onReturn = false) => {
      if (document.hidden || abort.signal.aborted || checking || settled || Date.now() >= Date.parse(nextCutoff ?? "")) return;
      const current = Date.now();
      const slow = current - started >= 600_000;
      if (slow) {
        setSlow(true);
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
    if (!document.hidden) timer = window.setTimeout(() => void check(),delay);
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
  },[polling,isLanguage,learningDay,nextCutoff,subjectUrl,refresh]);

  useLiveRefresh(async () => {
    const status = await apiJson<Pick<BookLessons, "initial" | "nightly" | "setup" | "setupState" | "sourceHold">>(subjectUrl + "/lessons?view=status" + params);
    if (status.setup !== book?.setup || status.setupState !== book?.setupState || status.sourceHold !== book?.sourceHold ||
        status.initial?.status !== book?.initial?.status || status.nightly?.status !== book?.nightly?.status) await refresh();
  },book?.setupState === "pending" || (!canPoll && isPending(book?.nightly?.status)),5000);

  const acceptPlan = useCallback((status: PlanStatus) => {
    setSubmitted(status);
    setSlow(false);
    if (!isPending(status.plan?.status)) void refresh();
  },[refresh]);
  return { data, error, refresh, plan, acceptPlan, acceptSubject, slow: slow && pending };
}
