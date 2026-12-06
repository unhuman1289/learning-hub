"use client";
import { PostIt } from "../../components/notebook/post-it";
import { useState } from "react";
import { words } from "./words";
import type { NextAction } from "./next-action";
import { apiJson } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";
import type { AssignmentSummary } from "../../lib/lesson-v2/assignment-summary";
import { languageSkillLabels } from "./language-labels";

export function TodayBoard({ learner, go, actions, loading, onSnoozed, preparing, summaries, otherLanguageActions = [], loadError, reload, animate }: {
  learner: string | null;
  go: (route: Route) => void;
  actions: ReadonlyMap<string, NextAction>;
  loading: boolean;
  onSnoozed: (id: string) => void;
  preparing: { subjectId: string; title: string; writing: boolean }[];
  summaries: AssignmentSummary[];
  otherLanguageActions?: readonly NextAction[];
  loadError: string;
  reload: () => Promise<void>;
  animate: boolean;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  async function snooze(id: string) {
    setBusy(id);
    setError("");
    try {
      await apiJson("/api/lessons/" + id + "/snooze", { method: "POST" });
      onSnoozed(id);
      await reload();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const waiting = preparing.filter(job => !actions.has(job.subjectId));
  const summaryBySubject = new Map(summaries.map(summary=>[summary.subjectId,summary]));
  const preparingBySubject = new Map(preparing.map(job=>[job.subjectId,job]));

  return (
    <section aria-label="Bài tiếp theo" aria-busy={loading}>
      {(error || loadError) && (
        <p role="alert" className="mb-3 rounded-sm bg-paper px-3 py-2 text-sm text-ink-paper">
          {error || loadError} {loadError && <button type="button" className={buttonClass("secondary")} onClick={() => void reload()}>Thử lại</button>}
        </p>
      )}
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4 px-1 py-2">
        {[...actions.values()].map(({ item, route, label }, index) => {
          const summary = summaryBySubject.get(item.subjectId);
          const skill = item.languageSkill && languageSkillLabels[item.languageSkill];
          const preparing = preparingBySubject.get(item.subjectId);
          const others = otherLanguageActions.filter(action=>action.item.subjectId===item.subjectId);
          return (
          <PostIt key={item.id} color="bg-postit-yellow" index={index} animate={animate} compact>
            <p className="font-hand text-base leading-5">{[item.subjectTitle,skill,item.minutes > 0 && `${item.minutes} phút`].filter(Boolean).join(" · ")}</p>
            <p className="mt-1 break-words font-hand text-[22px] leading-6">{item.title}</p>
            {item.reason && <p className="mt-1 font-hand text-base leading-5">{item.reason}</p>}
            {summary && <AssignmentCounts summary={summary} />}
            {preparing && <p className="mt-1 text-sm" role="status">{preparing.writing ? "Đang soạn thêm bài" : "Đang chờ soạn thêm bài"}</p>}
            <div className="mt-auto flex flex-wrap items-center gap-x-3 pt-2">
              <RouteLink route={route} go={go}
                className={buttonClass(index === 0 ? "primary" : "secondary","lh-glass-control")}>
                {label}{index === 0 && <span aria-hidden="true">→</span>}
              </RouteLink>
              {item.lessonId && !learner && (
                <button type="button" disabled={busy !== null}
                  className={buttonClass("secondary", "lh-glass-control")}
                  onClick={() => void snooze(item.lessonId!)}>{words.action.later}</button>
              )}
            </div>
            {!!others.length && <ul aria-label="Bài khác trong sổ" className="mt-2 border-t border-current/20">
              {others.map(action=><li key={action.item.id}>
                <RouteLink route={action.route} go={go} className="flex min-h-11 items-center gap-2 text-sm underline underline-offset-2">
                  {action.item.languageSkill && <span className="shrink-0">{languageSkillLabels[action.item.languageSkill]} ·</span>}
                  <span className="min-w-0 break-words">{action.item.title}</span>
                </RouteLink>
              </li>)}
            </ul>}
          </PostIt>
        );})}
        {waiting.map(({ subjectId, title, writing }, index) => (
          <PostIt key={subjectId} color="bg-postit-yellow" index={actions.size + index} compact>
            <p className="font-hand text-xl" role="status">{writing ? "Đang soạn bài" : "Đang chờ soạn bài"} · {title}</p>
          </PostIt>
        ))}
      </ul>
      {!loading && !actions.size && !waiting.length && !loadError && <p className="px-3 py-2 text-oak-ink">Không có bài đang mở.</p>}
    </section>
  );
}

function AssignmentCounts({summary}:{summary:AssignmentSummary}) {
  const states = [[summary.notStarted,"chưa làm"],[summary.inProgress,"đang làm"],
    [summary.grading,"chờ chấm"],[summary.correction,"cần sửa"],[summary.completed,"đã xong"]] as const;
  const text = states.filter(([n])=>n>0).map(([n,label])=>n+" "+label).join(" · ");
  return <div className="mt-2 space-y-0.5 text-sm leading-5 tabular-nums">
    {text && <p>{text}</p>}
    {summary.weekAssigned>0 && <p>Tuần này {summary.weekCompleted}/{summary.weekAssigned} bài</p>}
  </div>;
}
