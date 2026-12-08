"use client";
import { SketchIcon } from "../sketch-icons";

import type { readCompletedNotebookLessons } from "../../../lib/lesson-v2/notebook-list";
import { berlinDay } from "../../../lib/daily-policy";
import type { Route } from "../use-route";
import { RouteLink } from "../ui";
import type { useFolioPanels } from "./use-folio-panels";
import { useEffect, useRef, useState } from "react";
import { shortDay, pencilLink } from "../paper-bits";
import { SubmissionDate } from "../lesson/submission-date";
import { apiJson } from "../api";

function HistoryDownloads({ subjectId, learner }: { subjectId: string; learner: string | null }) {
  const query = new URLSearchParams({ subject: subjectId, ...(learner ? { learner } : {}), days: "3660" });
  return <p className="mt-2 flex flex-wrap gap-4">
    <a className={pencilLink + " gap-1"} href={`/api/history?${query}&format=md`}><SketchIcon name="download" size={17} />Tải Markdown</a>
    <a className={pencilLink + " gap-1"} href={`/api/history?${query}&format=csv`}><SketchIcon name="download" size={17} />Tải CSV</a>
  </p>;
}

type HistoryPage = Awaited<ReturnType<typeof readCompletedNotebookLessons>>;

export function NotebookHistory({ subjectId, learner, go, panels, revision }: {
  subjectId: string; learner: string | null; go: (route: Route) => void; panels: ReturnType<typeof useFolioPanels>; revision: string;
}) {
  const [history, setHistory] = useState<HistoryPage | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pages, setPages] = useState(() => {
    let count = 1;
    while (panels.isOpen("history-page-" + (count + 1))) count++;
    return count;
  });
  const fetched = useRef<{ revision: string; pages: number; history: HistoryPage } | null>(null);
  const url = `/api/subjects/${subjectId}/lessons?view=completed${learner ? "&learner=" + encodeURIComponent(learner) : ""}`;
  useEffect(() => {
    const request = new AbortController();
    const previous = fetched.current;
    const base = previous?.revision === revision ? previous : null;
    async function read() {
      setLoading(true);
      setError(false);
      try {
        let next = base?.history;
        let count = base?.pages ?? 0;
        while (count < pages && (!next || next.nextOffset !== null)) {
          const slice = await apiJson<HistoryPage>(url + "&offset=" + (next?.nextOffset ?? 0), { signal: request.signal });
          next = { ...slice, lessons: [...(next?.lessons ?? []), ...slice.lessons] };
          count++;
        }
        if (!request.signal.aborted && next) {
          fetched.current = { revision, pages: count, history: next };
          setHistory(next);
        }
      } catch {
        if (!request.signal.aborted) setError(true);
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }
    void read();
    return () => request.abort();
  }, [pages, retry, revision, url]);
  const months = new Map<string, HistoryPage["lessons"]>();
  for (const row of history?.lessons ?? []) {
    const month = berlinDay(new Date(row.completedAt)).slice(0, 7);
    const rows = months.get(month) ?? [];
    rows.push(row);
    months.set(month, rows);
  }
  return <div className="pb-2">
    {error && <p role="alert">Chưa tải được bài cũ. <button className={pencilLink} onClick={() => setRetry(n => n + 1)}>Thử lại</button></p>}
    {!history && !error && <p role="status">Đang đọc bài cũ…</p>}
    {history && !history.lessons.length && <p>Chưa có bài đã xong.</p>}
    {[...months].map(([month, rows]) => <details key={month} className="border-b border-rule" open={panels.isOpen("month-" + month)}>
      <summary className="lh-text-button" onClick={event => {
        event.preventDefault();
        panels.setOpen("month-" + month, !panels.isOpen("month-" + month));
      }}>Tháng {Number(month.slice(5))}/{month.slice(0, 4)} · {rows.length} bài</summary>
      <ul className="ml-3 pb-2">{rows.map(row => <li key={row.id} className="min-w-0">
        {row.type === "speaking-feedback" ? <strong>{row.title}</strong> :
          <RouteLink route={{ view: row.type, id: row.id }} go={go} className={pencilLink + " break-words"}>{row.title}</RouteLink>}
        {row.feedback && <p className="whitespace-pre-line text-sm">{row.feedback}</p>}
        <span className="text-sm text-muted-paper"> · {shortDay(berlinDay(new Date(row.completedAt)))}</span>
        <SubmissionDate firstSubmittedAt={row.firstSubmittedAt} lastResubmittedAt={row.lastResubmittedAt} />
      </li>)}</ul>
    </details>)}
    {history?.nextOffset != null && !error && <button className={pencilLink} disabled={loading} onClick={() => {
      panels.setOpen("history-page-" + (pages + 1), true);
      setPages(pages + 1);
    }}>{loading ? "Đang đọc…" : "Xem bài cũ hơn"}</button>}
    <HistoryDownloads subjectId={subjectId} learner={learner} />
  </div>;
}
