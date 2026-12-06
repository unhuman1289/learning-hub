"use client";
import type { NextAction } from "./next-action";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";
import type { AssignmentSummary } from "../../lib/lesson-v2/assignment-summary";
import type { ShelfSubject } from "./use-shelf";
import { localeForSpeaking } from "../../lib/speaking/contracts";
import { notebookLanguage, NotebookBadge } from "./notebook-glance";

export function TodayBoard({ go, actions, loading, preparing, summaries, subjects, week, loadError, reload, speakingReady }: {
  go: (route: Route) => void;
  actions: ReadonlyMap<string, NextAction>;
  loading: boolean;
  speakingReady: boolean;
  preparing: { subjectId: string; title: string; writing: boolean }[];
  summaries?: AssignmentSummary[];
  subjects: readonly ShelfSubject[];
  week: string;
  loadError: string;
  reload: () => Promise<void>;
}) {
  const summaryBySubject = new Map(summaries?.map(summary => [summary.subjectId, summary]));
  const preparingBySubject = new Map(preparing.map(job => [job.subjectId, job]));
  const byId = new Map(subjects.map(subject => [subject.id, subject]));
  const ordered = [...new Set([...actions.keys(), ...preparingBySubject.keys(), ...byId.keys()])];

  return (
    <section aria-label="Bài tiếp theo" aria-busy={loading}>
      <div className="lh-section-top"><h2>Theo từng sổ</h2><small>{week}</small></div>
      {loadError && <p role="alert">{loadError} <button type="button" className="lh-text-button" onClick={() => void reload()}>Thử lại</button></p>}
      {loading && <p role="status">Đang tải việc theo sổ…</p>}
      {!!ordered.length && <ul className="lh-panel lh-list">
        {ordered.map(id => {
          const subject = byId.get(id);
          const action = actions.get(id);
          const summary = summaryBySubject.get(id);
          const job = preparingBySubject.get(id);
          const title = subject?.title ?? action?.item.subjectTitle ?? job?.title ?? "";
          const language = subject && notebookLanguage(subject);
          const callable = speakingReady && !!language && !!localeForSpeaking(language) &&
            subject?.status === "active" && subject.sensitivity === "normal" && subject.systemKind !== "explore";
          const state = subject?.status === "paused" ? "Tạm dừng"
            : job ? job.writing ? action ? "Đang soạn thêm bài" : "Đang soạn bài"
              : action ? "Đang chờ soạn thêm bài" : "Đang chờ soạn bài"
            : subject?.status === "setup" ? "Đang mở sổ"
            : summaries && !summary ? "Chưa có bài trong tuần" : "";
          return <li key={id} className="lh-row">
            <RouteLink route={{view:"book",id}} go={go} aria-label={`Xem sổ ${title}`} aria-describedby={state || summary ? `desk-detail-${id}` : undefined} className="lh-row-main">
              <NotebookBadge title={title} subject={subject} />
              <span>
                <strong>{title}</strong>
                <span id={`desk-detail-${id}`}>
                {state && <small role={job ? "status" : undefined}>{state}</small>}
                {summary && <AssignmentCounts summary={summary} />}
                </span>
                {language && <small className="lh-desk-skills">Đọc · Viết · Nghe · Nói</small>}
              </span>
              {!action && !callable && <span className="lh-row-next ml-auto" aria-hidden="true">›</span>}
            </RouteLink>
            {(action || callable) && <div className="lh-desk-actions">
            {action && <RouteLink route={action.route} go={go} className={buttonClass(id === ordered[0] ? "primary" : "secondary","lh-row-next")}>
              {action.label} <span aria-hidden="true">→</span>
            </RouteLink>}
            {callable && <RouteLink route={{view:"practice-speaking",id}} go={go}
              aria-label={`Gọi Bột · ${title}`} className="lh-text-button">Gọi Bột</RouteLink>}
            </div>}
          </li>;
        })}
      </ul>}
      {!loading && !ordered.length && !loadError && <p>Chưa có sổ trên bàn học.</p>}
    </section>
  );
}

function AssignmentCounts({summary}:{summary:AssignmentSummary}) {
  const states = [[summary.notStarted,"chưa làm"],[summary.inProgress,"đang làm"],
    [summary.grading,"chờ chấm"],[summary.correction,"cần sửa"]] as const;
  const status = states.filter(([n])=>n>0).map(([n,label])=>n+" "+label).join(" · ");
  return <small className="tabular-nums">
    {status}{status && summary.weekAssigned>0 && " · "}
    {summary.weekAssigned>0 && `Tuần này ${summary.weekCompleted}/${summary.weekAssigned} bài`}
  </small>;
}
