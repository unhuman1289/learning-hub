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
import type { NextAction } from "../next-action";
import type { BookLessons, Plan, PlanStatus } from "./use-book";
import { languageSkillLabels } from "../language-labels";
import type { readLanguageDayPlan } from "../../../lib/ai-jobs/request-language-plan";
type LanguagePlan = Awaited<ReturnType<typeof readLanguageDayPlan>>;

export function NotebookToday({ subject, book, actions, language, showingReview, learner, go, refresh, onSnoozed, languagePlan, offline = false }: {
  actions: NextAction[]; language: boolean; showingReview: boolean;
  subject: ShelfSubject; book: BookLessons; learner: string | null;
  languagePlan: LanguagePlan;
  offline?: boolean;
  go: (route: Route) => void; refresh: () => Promise<void>; onSnoozed: (id: string) => void;
}) {
  const [snoozeError, setSnoozeError] = useState("");
  const [snoozing, setSnoozing] = useState(false);
  async function snooze(id: string) {
    setSnoozing(true);
    setSnoozeError("");
    try {
      await apiJson("/api/lessons/" + id + "/snooze", { method:"POST" });
      onSnoozed(id);
      await refresh();
    } catch (cause) {
      setSnoozeError((cause as Error).message);
    } finally { setSnoozing(false); }
  }
  const open = book.lessons.filter(row => !row.completedAt);
  const [action] = actions;
  const tasks = actions.filter(({item})=>item.lessonId || item.speakingId || item.journey || !showingReview);
  const journey = tasks.find(({item})=>item.journey);
  const ordinary = tasks.filter(task=>task!==journey).map(task=>
    journey && task.label==="Học tiếp" ? {...task,label:"Mở bài đang dở"} : task);
  const selected = open.find(row => row.id === action?.item.lessonId);
  const writing = [book.nightly?.status, book.initial?.status, languagePlan?.status].some(status => status === "queued" || status === "leased");
  const practice = book.speakingAvailable && !learner &&
    <RouteLink route={{view:"practice-speaking",id:subject.id}} go={go}
      className={buttonClass("secondary","lh-cta")}>Luyện nói với Bột</RouteLink>;
  const taskLink = ({item,route,label,localDraft}: NextAction) =>
    <RouteLink route={route} go={go} aria-label={label+" · "+item.title} className="lh-task">
      <span className="min-w-0">
        {!language && item.languageSkill && <span className="lh-task-label">{languageSkillLabels[item.languageSkill]}</span>}
        <strong>{item.title}</strong>
        {(item.minutes>0 || localDraft) && <small>{[item.minutes>0 && item.minutes+" phút",localDraft && "Có bản nháp trên máy này"].filter(Boolean).join(" · ")}</small>}
      </span>
      <span className="lh-task-status" data-primary={!item.speakingSuspended && item.id===action?.item.id || undefined}>{label}</span>
    </RouteLink>;
  return <section aria-labelledby="notebook-today" className="lh-folio-work">
      <h2 id="notebook-today" className="sr-only">Bài cần học</h2>
      {!learner && !offline && !book.sourceHold && book.knowledgeCoverage==="needs-owned-source" &&
        <p className="text-sm text-muted-paper">Chưa có nguồn dùng được của sổ này.</p>}
      {!learner && !offline && !book.sourceHold && (book.knowledgeCoverage==="needs-topic" || book.knowledgeCoverage==="needs-public-source") &&
        <p className="text-sm text-muted-paper">Chưa có nguồn tri thức phù hợp cho sổ này.</p>}
      {(book.setup || subject.status === "paused" || writing || book.sourceHold || !tasks.length) &&
        <p role="status" className="lh-empty flex items-center gap-2">
          {book.sourceHold ? book.sourceHold + "." : book.setupState === "pending" ? <><SketchIcon name="hourglass" size={20} />Đang chuẩn bị bài đầu tiên.</>
            : writing ? <><SketchIcon name="hourglass" size={20} />Bài hôm nay đang được soạn.</>
            : book.setup ? "Chưa lưu được bài đầu tiên."
            : subject.status === "paused" ? "Sổ đang tạm dừng." : "Hôm nay không có bài cần mở."}
        </p>}
      {journey?.item.journey && <div className="mb-4 space-y-2 border-b border-rule pb-4">
        <h3 className="font-print text-2xl">{journey.item.title}</h3>
        <p>{journey.item.journey.situation}</p>
        <p>{journey.item.journey.goal}</p>
        <p className="text-sm text-muted-paper">{journey.item.journey.ordinal!==null && journey.item.journey.status!=="submitted"
          ? `Bước ${journey.item.journey.ordinal+1}/${journey.item.journey.count} · ${journey.item.journey.label}` : journey.item.reason}</p>
        <RouteLink route={journey.route} go={go} className={buttonClass("primary","lh-cta")}>{journey.label}</RouteLink>
      </div>}
      {!!ordinary.length && <ul aria-label="Bài học hiện có">
        {ordinary.map((task, index) => <li key={task.item.id} className="lh-row">
          {!language && !journey && index === 0 ? <>
            <div className="min-w-0 flex-1">
              <strong>{task.item.title}</strong>
              {(task.item.minutes > 0 || task.item.reason) && <small>{[task.item.minutes > 0 && task.item.minutes + " phút", task.item.reason].filter(Boolean).join(" · ")}</small>}
            </div>
            <RouteLink route={task.route} go={go} className={buttonClass("primary", "lh-cta")}>{task.label}</RouteLink>
          </> : taskLink(task)}
        </li>)}
      </ul>}
      {!language && practice}
      {open.filter(row=>row.snoozedUntil && row.snoozedUntil>book.day && !actions.some(action=>action.item.id===row.id)
        && !languagePlan?.unavailableIds.includes(row.id)).map(row=><p key={row.id} className="text-sm">
        <RouteLink route={{view:"lesson",id:row.id}} go={go} className="lh-text-button">{row.title}</RouteLink> · Đã để sau
      </p>)}
      {!offline && !learner && selected && <button type="button" className="lh-text-button" disabled={snoozing}
        onClick={() => void snooze(selected.id)}>{words.action.later}</button>}
      {snoozeError && <p role="alert">{snoozeError}</p>}
    </section>;
}

export function NotebookRequests({ subject, book, plan, slow, canRequestDaily, dailyRequestBlocked, goalWriter, onPlan, requests, go, refresh }: {
  subject: ShelfSubject; book: BookLessons; plan: Plan | null; slow: boolean; canRequestDaily: boolean;
  dailyRequestBlocked: boolean; goalWriter?: boolean; onPlan: (status: PlanStatus) => void; requests: Awaited<ReturnType<typeof listRequests>>;
  go: (route: Route) => void; refresh: () => Promise<void>;
}) {
  if (subject.status !== "active" || book.setup) return null;
  const bySkill = !goalWriter && subject.learningPurpose === "language";
  const sharedRequest = bySkill || canRequestDaily || dailyRequestBlocked;
  return <>
    {sharedRequest && <NotebookPlanRequest subjectId={subject.id} plan={plan} language={bySkill} slow={slow} blocked={dailyRequestBlocked} onSaved={onPlan} />}
    {book.adaptive ? <AdaptiveRequests initial={requests} subjectId={subject.id} sourceScope={subject.sourceScope} learner={null} go={go} onSaved={refresh} personalOnly={sharedRequest && !goalWriter} />
      : !sharedRequest && !book.lessons.length &&
        <NewLessonRequest initial={requests} subjectId={subject.id} onOpen={id => { void refresh(); go({ view: "lesson", id }); }} />}
  </>;
}
