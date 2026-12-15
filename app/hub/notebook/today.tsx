import { useState } from "react";
import { apiJson } from "../api";
import { words } from "../words";
import type { ShelfSubject } from "../use-shelf";
import type { Route } from "../use-route";
import { NotebookPlanRequest } from "./skill-plan-request";
import { NewLessonRequest } from "../new-lesson-request";
import { AdaptiveRequests } from "./request-icons";
import { SketchIcon } from "../sketch-icons";
import { buttonClass, RouteLink } from "../ui";
import type { listRequests } from "../../../lib/requests/service";
import type { NotebookAction, selectNotebookAction } from "./next-action";
import type { BookLessons, Plan, PlanStatus } from "./use-book";
import type { useFolioPanels } from "./use-folio-panels";
import { languageSkillLabels } from "../language-labels";

type Panels = ReturnType<typeof useFolioPanels>;

export function NotebookToday({ subject, book, selection, learner, go, refresh, plan, panels, opening, openError, openAction }: {
  selection?: ReturnType<typeof selectNotebookAction>;
  subject: ShelfSubject; book: BookLessons; learner: string | null; plan: Plan | null;
  panels: Panels; opening: boolean; openError: string;
  go: (route: Route) => void; refresh: () => Promise<void>;
  openAction: (route: Route, action: NotebookAction) => Promise<void>;
}) {
  const [snoozeError, setSnoozeError] = useState("");
  const [snoozing, setSnoozing] = useState(false);
  async function snooze(id: string) {
    setSnoozing(true);
    setSnoozeError("");
    try {
      await apiJson("/api/lessons/" + id + "/snooze", { method:"POST" });
      await refresh();
    } catch (cause) {
      setSnoozeError((cause as Error).message);
    } finally { setSnoozing(false); }
  }
  const action = selection?.primary;
  const alternatives = selection?.others ?? [];
  const unavailable = plan && "skills" in plan ? plan.unavailableIds : [];
  const snoozed = book.lessons.filter(row => !row.completedAt && row.snoozedUntil && row.snoozedUntil > book.day && !unavailable.includes(row.id));
  const writing = [book.nightly?.status, book.initial?.status, plan?.status].some(status => status === "queued" || status === "leased");
  const otherOpen = panels.isOpen("other");
  return <section aria-label="Bài cần học" className="lh-folio-work" aria-busy={opening || undefined}>
    {!learner && !action && !book.sourceHold && book.knowledgeCoverage === "needs-owned-source" &&
      <p className="text-muted-paper">Chưa có nguồn dùng được của sổ này.</p>}
    {!learner && !action && !book.sourceHold && (book.knowledgeCoverage === "needs-topic" || book.knowledgeCoverage === "needs-public-source") &&
      <p className="text-muted-paper">Chưa có nguồn tri thức phù hợp cho sổ này.</p>}
    {!action && !selection?.requestPrimary &&
      <p role="status" className="lh-empty">
        {book.sourceHold ? book.sourceHold + "." : book.setupState === "pending" ? "Đang chuẩn bị bài đầu tiên."
          : plan?.status === "prepared" ? "Đang chờ đến lượt giao bài."
          : writing ? "Bài hôm nay đang được soạn."
          : book.setup ? "Chưa lưu được bài đầu tiên."
          : subject.status === "paused" ? "Sổ đang tạm dừng."
          : learner ? "Chưa có bài đang học để xem."
          : "Hôm nay không có bài cần mở."}
      </p>}
    {action?.route && <div className="lh-folio-primary">
      {action.item.languageSkill && <p className="lh-task-label">{languageSkillLabels[action.item.languageSkill]}</p>}
      <h2>{action.item.title}</h2>
      {action.item.journey && <>
        <p>{action.item.journey.situation}</p>
        <p>{action.item.journey.goal}</p>
      </>}
      {action.detail && <p>{action.detail}</p>}
      <div className="lh-folio-action">
        <RouteLink route={action.route} go={route => void openAction(route, action)} aria-label={action.label + " · " + action.item.title} aria-disabled={opening || undefined}
          className={buttonClass("primary", "lh-cta")} data-notebook-primary="true">{action.label}</RouteLink>
        {action.snoozeId && <button type="button" className="lh-text-button" disabled={snoozing || opening}
          onClick={() => void snooze(action.snoozeId!)}>{words.action.later}</button>}
      </div>
    </div>}
    {(openError || snoozeError) && <p role="alert">{openError || snoozeError}</p>}
    {!!(alternatives.length || snoozed.length) && <details className="lh-folio-parent" open={otherOpen}>
      <summary className="lh-editorial-section" onClick={event => {event.preventDefault();panels.setOpen("other",!otherOpen);}}>
        Bài khác trong sổ<SketchIcon name="chevron" size={17} /></summary>
      <ul aria-label="Bài khác trong sổ">
        {alternatives.map(other => {
          const content = <>
            <span className="min-w-0">
              {other.item.languageSkill && <span className="lh-task-label">{languageSkillLabels[other.item.languageSkill]}</span>}
              <strong>{other.item.title}</strong>
              {other.detail && <small>{other.detail}</small>}
            </span>
            <span className="lh-task-status">{other.label}</span>
          </>;
          return <li key={other.item.id} className="lh-row">
            <RouteLink route={other.route} go={route => void openAction(route, other)} aria-label={other.label + " · " + other.item.title}
              className="lh-task">{content}</RouteLink>
          </li>;
        })}
        {snoozed.map(row => <li key={row.id} className="lh-row">
          <RouteLink route={{view:"lesson", id:row.id}} go={go} className="lh-task">
            <strong>{row.title}</strong><span className="lh-task-status">Đã để sau</span>
          </RouteLink>
        </li>)}
      </ul>
    </details>}
  </section>;
}

export function NotebookRequests({ subject, book, plan, slow, canRequestDaily, requestPrimary, dailyRequestBlocked, goalWriter, language, onPlan, requests, go, refresh, panels }: {
  subject: ShelfSubject; book: BookLessons; plan: Plan | null; slow: boolean; canRequestDaily: boolean; requestPrimary: boolean;
  dailyRequestBlocked: boolean; goalWriter?: boolean; language: boolean; onPlan: (status: PlanStatus) => void; requests: Awaited<ReturnType<typeof listRequests>>;
  go: (route: Route) => void; refresh: () => void; panels: Panels;
}) {
  const sharedRequest = language || canRequestDaily || dailyRequestBlocked;
  const daily = sharedRequest && (!book.sourceHold || plan) && <NotebookPlanRequest subjectId={subject.id} plan={plan} language={language} slow={slow}
    blocked={dailyRequestBlocked || !!book.sourceHold} primary={requestPrimary} onSaved={onPlan} />;
  const practice = book.speakingAvailable && !language;
  const legacyRequest = !book.adaptive && !sharedRequest && !book.lessons.length;
  const extras = book.adaptive || legacyRequest || practice;
  const extrasOpen = panels.isOpen("extras");
  return <>
    {daily && <div className="lh-folio-daily" aria-label="Bài chính">{daily}</div>}
    {extras && <details className="lh-folio-parent" open={extrasOpen}>
      <summary className="lh-editorial-section" onClick={event => {event.preventDefault();panels.setOpen("extras",!extrasOpen);}}>
        Luyện thêm<SketchIcon name="chevron" size={17} /></summary>
      <div className="lh-folio-requests">
        {practice && <RouteLink route={{view:"practice-speaking", id:subject.id}} go={go} className={buttonClass("secondary","lh-cta")}>Luyện nói với Bột</RouteLink>}
        {book.adaptive ? <AdaptiveRequests initial={requests} subjectId={subject.id} sourceScope={subject.sourceScope} learner={null}
          go={go} onSaved={refresh} personalOnly={sharedRequest && !goalWriter} />
          : legacyRequest && <NewLessonRequest initial={requests} subjectId={subject.id}
            onOpen={id => { void refresh(); go({view:"lesson", id}); }} />}
      </div>
    </details>}
  </>;
}
