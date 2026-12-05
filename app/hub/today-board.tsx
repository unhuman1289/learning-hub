"use client";
import { PostIt } from "../../components/notebook/post-it";
import { useState } from "react";
import { words } from "./words";
import type { NextAction } from "./next-action";
import { apiJson } from "./api";
import { buttonClass, RouteLink } from "./ui";
import type { Route } from "./use-route";

export function TodayBoard({ learner, go, actions, loading, onSnoozed, preparing, loadError, reload, animate }: {
  learner: string | null;
  go: (route: Route) => void;
  actions: ReadonlyMap<string, NextAction>;
  loading: boolean;
  onSnoozed: (id: string) => void;
  preparing: { subjectId: string; title: string; writing: boolean }[];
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

  return (
    <section aria-label="Bài tiếp theo" aria-busy={loading}>
      {(error || loadError) && (
        <p role="alert" className="mb-3 rounded-sm bg-paper px-3 py-2 text-sm text-ink-paper">
          {error || loadError} {loadError && <button type="button" className={buttonClass("secondary")} onClick={() => void reload()}>Thử lại</button>}
        </p>
      )}
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4 px-1 py-2">
        {[...actions.values()].map(({ item, route, label }, index) => (
          <PostIt key={item.id} color="bg-postit-yellow" index={index} animate={animate} compact>
            <p className="font-hand text-base leading-5">{item.subjectTitle}{item.minutes > 0 ? ` · ${item.minutes} phút` : ""}</p>
            <p className="mt-1 break-words font-hand text-[22px] leading-6">{item.title}</p>
            {item.reason && <p className="mt-1 font-hand text-base leading-5">{item.reason}</p>}
            <div className="mt-auto flex flex-wrap items-center gap-x-3 pt-2">
              <RouteLink route={route} go={go}
                className={buttonClass(index === 0 ? "primary" : "secondary", index > 0 ? "text-postit-ink" : undefined)}>
                {label}{index === 0 && <span aria-hidden="true">→</span>}
              </RouteLink>
              {item.lessonId && !learner && (
                <button type="button" disabled={busy !== null}
                  className={buttonClass("secondary", "text-postit-ink")}
                  onClick={() => void snooze(item.lessonId!)}>{words.action.later}</button>
              )}
            </div>
          </PostIt>
        ))}
        {waiting.map(({ subjectId, title, writing }, index) => (
          <PostIt key={subjectId} color="bg-postit-yellow" index={actions.size + index} compact>
            <p className="font-hand text-xl" role="status">{writing ? "Đang soạn bài" : "Đang chờ soạn bài"} · {title}</p>
          </PostIt>
        ))}
      </ul>
    </section>
  );
}
