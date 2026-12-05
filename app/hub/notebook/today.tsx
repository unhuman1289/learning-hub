import type { ShelfSubject } from "../use-shelf";
import type { Route } from "../use-route";
import { AdaptiveRequests } from "./request-icons";
import { NewLessonRequest } from "../new-lesson-request";
import { SketchIcon } from "../sketch-icons";
import { pencil, pencilLink } from "../paper-bits";
import { buttonClass, RouteLink } from "../ui";
import type { listRequests } from "../../../lib/requests/service";
import type { TodayItem } from "../../../lib/today";
import type { NextAction } from "../next-action";
import type { BookLessons } from "./use-book";

export function NotebookToday({ subject, book, action, today, showingReview, learner, go, refresh, requests }: {
  action?: NextAction; today: TodayItem[]; showingReview: boolean;
  subject: ShelfSubject; book: BookLessons; learner: string | null;
  requests: Awaited<ReturnType<typeof listRequests>>;
  go: (route: Route) => void; refresh: () => void;
}) {
  const open = book.lessons.filter(row => !row.completedAt);
  const selected = open.find(row => row.id === action?.item.lessonId);
  const eligible = new Set(today.map(item => item.lessonId));
  const extras = open.filter(row => row.id !== selected?.id && eligible.has(row.id));
  const reason = selected?.reason || action?.item.reason;
  const writing = [book.nightly?.status, book.initial?.status].some(status => status === "queued" || status === "leased");
  const canRequest = !learner && subject.status === "active" && !book.setup;
  return <section aria-labelledby="notebook-today">
      <h2 id="notebook-today" className="mb-3 font-print text-2xl">Hôm nay</h2>
      {action ? <div className="grid min-w-0 justify-items-start gap-1">
        <h3 className="break-words font-print text-2xl leading-tight">{action.item.title}</h3>
        <p className={pencil}>{selected?.total ? selected.attempted + "/" + selected.total + " câu" : ""}{action.item.minutes ? (selected?.total ? " · " : "") + action.item.minutes + " phút" : ""}</p>
        {reason && <p className="text-sm leading-6 text-muted">{reason}</p>}
        {(action.item.lessonId || !showingReview) && <RouteLink route={action.route} go={go} className={buttonClass("primary", "mt-1")}>
          {action.label} <span aria-hidden="true">→</span>
        </RouteLink>}
      </div> : <p role="status" className={pencil + " flex items-center gap-2"}>
        {book.setupState === "pending" ? <><SketchIcon name="hourglass" size={20} />Đang chuẩn bị bài đầu tiên.</>
          : writing ? <><SketchIcon name="hourglass" size={20} />Bài hôm nay đang được soạn.</>
          : book.setup ? "Chưa lưu được bài đầu tiên." : "Bạn đã xong phần hôm nay."}
      </p>}
      {!!extras.length && <details className="mt-3"><summary className="min-h-11 cursor-pointer content-center font-hand text-lg text-accent-paper">{extras.some(row => row.slot === "primary") ? "Bài khác" : "Bài luyện thêm"} · {extras.length}</summary>
        <ul>{extras.map(row => <li key={row.id}><RouteLink route={{ view: "lesson", id: row.id }} go={go} className={pencilLink}>{row.title}</RouteLink>
          {row.minutes ? <span className={pencil}> · {row.minutes} phút</span> : null}</li>)}</ul></details>}
      {canRequest && <div className="mt-auto pt-3">
        {book.adaptive ? <AdaptiveRequests initial={requests} subjectId={subject.id} learner={learner} go={go} onSaved={refresh} />
          : !open.length && <NewLessonRequest initial={requests} subjectId={subject.id} onOpen={id => { void refresh(); go({ view: "lesson", id }); }} />}
      </div>}
    </section>;
}
