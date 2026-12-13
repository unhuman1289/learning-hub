"use client";

// Warm only the reader code. Answers, history and lesson text require a fresh,
// authorized read after navigation, even if the notebook was just verified.
declare global { interface Window { __lhLessonReader?: typeof import("../lesson-v2/reader").LessonReader } }

let prepared: { owner: string; learner: string | null; id: string } | undefined;

export function isReaderPrefetched(owner: string, learner: string | null, id: string) {
  return prepared?.owner === owner && prepared.learner === learner && prepared.id === id;
}

export function prefetchLesson(owner: string, learner: string | null, id: string) {
  if (document.hidden) return;
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (connection?.saveData || /(^|-)2g$/.test(connection?.effectiveType ?? "")) return;
  let active = true;
  performance.mark("f3:chunk-import-start");
  void import("../lesson-v2/reader").then(module => {
    if (!active || document.hidden) return;
    window.__lhLessonReader = module.LessonReader;
    prepared = { owner, learner, id };
    document.documentElement.dataset.prefetchedLesson = id;
    performance.mark("f3:chunk-import-ready");
  }, () => {});
  return () => {
    active = false;
    prepared = undefined;
    delete document.documentElement.dataset.prefetchedLesson;
  };
}
