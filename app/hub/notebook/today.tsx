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
import { speakingUnavailable } from "../../../lib/speaking/contracts";

type LanguagePlan = Awaited<ReturnType<typeof readLanguageDayPlan>>;
const blockedText: Record<string, string> = {
  no_source: "Chưa có nguồn phù hợp", audio_unavailable: "Chưa có âm thanh", call_unavailable: speakingUnavailable,
  initial_incomplete: "Còn bài đầu tiên", prior_incomplete: "Còn bài đang học", assigned_today: "Đã giao hôm nay",
  below_minutes: "Không đủ thời gian trong lượt này", not_selected: "Để buổi sau",
  artifact_missing: "Bài chưa dùng được",
};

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
  const tasks = actions.filter(({item})=>item.lessonId || item.speakingId || !showingReview);
  const tagged = language ? tasks.filter(({item})=>!!item.languageSkill) : [];
  const ordinary = language ? tasks.filter(({item})=>!item.languageSkill) : tasks;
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
      {(book.setup || subject.status === "paused" || (writing && !language) || (!language && !tasks.length)) &&
        <p role="status" className="lh-empty flex items-center gap-2">
          {book.setupState === "pending" ? <><SketchIcon name="hourglass" size={20} />Đang chuẩn bị bài đầu tiên.</>
            : writing ? <><SketchIcon name="hourglass" size={20} />Bài hôm nay đang được soạn.</>
            : book.setup ? "Chưa lưu được bài đầu tiên."
            : subject.status === "paused" ? "Sổ đang tạm dừng." : "Hôm nay không có bài cần mở."}
        </p>}
      {language && <ul aria-label="Bốn kỹ năng" className="lh-editorial-lanes">
        {(Object.keys(languageSkillLabels) as (keyof typeof languageSkillLabels)[]).map(skill=>{
          const lane = tagged.filter(({item})=>item.languageSkill===skill);
          const blocker = languagePlan?.blocked.find(entry=>entry.skill===skill)?.reason;
          const status = offline ? "Chưa tải được" : subject.status === "paused" ? "Tạm dừng"
            : blocker ? blockedText[blocker] : writing ? "Đang chờ soạn" : "Chưa giao";
          const icon = { read: "learn", write: "practice", listen: "speaker", speak: "mic" } as const;
          return <li className="lh-editorial-lane" key={skill}>
            <h3><SketchIcon name={icon[skill]} size={16} />{languageSkillLabels[skill]}</h3>
            {lane.length ? <ul>{lane.map(task=><li key={task.item.id}>{taskLink(task)}</li>)}</ul>
              : skill==="speak" && practice ? <div>{practice}</div>
              : <p className="text-sm text-muted">{status}</p>}
          </li>;
        })}
      </ul>}
      {!!ordinary.length && <ul aria-label="Bài học hiện có">
        {ordinary.map((task, index) => <li key={task.item.id} className="lh-row">
          {!language && index === 0 ? <>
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

export function NotebookRequests({ subject, book, plan, slow, canRequestDaily, dailyRequestBlocked, onPlan, requests, go, refresh }: {
  subject: ShelfSubject; book: BookLessons; plan: Plan | null; slow: boolean; canRequestDaily: boolean;
  dailyRequestBlocked: boolean; onPlan: (status: PlanStatus) => void; requests: Awaited<ReturnType<typeof listRequests>>;
  go: (route: Route) => void; refresh: () => Promise<void>;
}) {
  if (subject.status !== "active" || book.setup) return null;
  const bySkill = subject.learningPurpose === "language";
  const sharedRequest = bySkill || canRequestDaily || dailyRequestBlocked;
  return <>
    {sharedRequest && <NotebookPlanRequest subjectId={subject.id} plan={plan} language={bySkill} slow={slow} blocked={dailyRequestBlocked} onSaved={onPlan} />}
    {book.adaptive ? <AdaptiveRequests initial={requests} subjectId={subject.id} learner={null} go={go} onSaved={refresh} personalOnly={sharedRequest} />
      : !sharedRequest && !book.lessons.length &&
        <NewLessonRequest initial={requests} subjectId={subject.id} onOpen={id => { void refresh(); go({ view: "lesson", id }); }} />}
  </>;
}
