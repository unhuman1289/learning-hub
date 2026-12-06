import { useState } from "react";
import { apiJson } from "../api";
import { words } from "../words";
import type { ShelfSubject } from "../use-shelf";
import type { Route } from "../use-route";
import { SkillPlanRequest } from "./skill-plan-request";
import { AdaptiveRequests } from "./request-icons";
import { NewLessonRequest } from "../new-lesson-request";
import { SketchIcon } from "../sketch-icons";
import { pencil, pencilLink } from "../paper-bits";
import { buttonClass, RouteLink } from "../ui";
import type { listRequests } from "../../../lib/requests/service";
import type { NextAction } from "../next-action";
import type { BookLessons } from "./use-book";
import { languageSkillLabels } from "../language-labels";

export function NotebookToday({ subject, book, actions, language, showingReview, learner, go, refresh, onSnoozed, requests }: {
  actions: NextAction[]; language: boolean; showingReview: boolean;
  subject: ShelfSubject; book: BookLessons; learner: string | null;
  requests: Awaited<ReturnType<typeof listRequests>>;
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
  const tagged = tasks.filter(({item})=>!!item.languageSkill);
  const showTasks = !language && tagged.length > 0 && subject.learningPurpose == null;
  const ordinary = language ? tasks.filter(({item})=>!item.languageSkill) : tasks;
  const selected = open.find(row => row.id === action?.item.lessonId);
  const eligible = new Set(actions.map(({item}) => item.lessonId));
  const extras = open.filter(row => row.id !== selected?.id && eligible.has(row.id));
  const reason = selected?.reason || action?.item.reason;
  const writing = [book.nightly?.status, book.initial?.status].some(status => status === "queued" || status === "leased");
  const canRequest = !learner && subject.status === "active" && !book.setup;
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
      <span className="lh-task-status">{label}</span>
    </RouteLink>;
  return <section aria-labelledby="notebook-today">
      <div className="lh-section-top">
        <h2 id="notebook-today">{language ? "Bốn kỹ năng" : "Hôm nay"}</h2>
        {!!book.week?.assigned && <small>{book.week.completed}/{book.week.assigned} đã xong</small>}
      </div>
      <div className="lh-panel lh-list">
      {language ? <>
        {!tagged.length && <p className="lh-skill-note">{subject.status === "paused" ? "Sổ đang tạm dừng." : "Chưa có bài theo kỹ năng."}</p>}
        <ul aria-label="Bốn kỹ năng">
        {(Object.keys(languageSkillLabels) as (keyof typeof languageSkillLabels)[]).map(skill=>{
          const lane = tagged.filter(({item})=>item.languageSkill===skill);
          const hasPractice = skill==="speak" && !lane.length && !!practice;
          return <li className="lh-skill-lane" key={skill}>
            <div className="lh-skill-heading">
              <h3>{languageSkillLabels[skill]}</h3>
              {hasPractice ? practice : !!tagged.length && !lane.length && <span className="lh-skill-empty">Chưa giao</span>}
            </div>
            {!!lane.length && <ul>{lane.map(task=><li key={task.item.id}>{taskLink(task)}</li>)}</ul>}
          </li>;
        })}
      </ul></> : showTasks ? <ul>
        {tasks.map(task=><li key={task.item.id} className="lh-row">{taskLink(task)}</li>)}
      </ul> : action ? <div className="lh-empty grid min-w-0 justify-items-start gap-1">
        <h3 className="break-words font-print text-2xl leading-tight">{action.item.title}</h3>
        <p className={pencil}>{selected?.total ? selected.attempted + "/" + selected.total + " câu" : ""}{action.item.minutes ? (selected?.total ? " · " : "") + action.item.minutes + " phút" : ""}</p>
        {reason && <p className="text-sm leading-6 text-muted">{reason}</p>}
        {(action.item.lessonId || !showingReview) && <RouteLink route={action.route} go={go} className={buttonClass("primary", "mt-1 lh-cta")}>
          {action.label} <span aria-hidden="true">→</span>
        </RouteLink>}
      </div> : <p role="status" className="lh-empty flex items-center gap-2">
        {book.setupState === "pending" ? <><SketchIcon name="hourglass" size={20} />Đang chuẩn bị bài đầu tiên.</>
          : writing ? <><SketchIcon name="hourglass" size={20} />Bài hôm nay đang được soạn.</>
          : book.setup ? "Chưa lưu được bài đầu tiên."
          : subject.status === "paused" ? "Sổ đang tạm dừng." : "Hôm nay không có bài cần mở."}
      </p>}
      </div>
      {language && !!ordinary.length && <section className="mt-3" aria-label="Bài học hiện có">
        <h3 className="font-semibold">Bài học hiện có</h3>
        <ul className="lh-panel lh-list">{ordinary.map(task=><li key={task.item.id} className="lh-row">{taskLink(task)}</li>)}</ul>
      </section>}
      {!language && !showTasks && !!extras.length && <details className="mt-3"><summary className="min-h-11 cursor-pointer content-center font-hand text-lg text-accent-paper">{extras.some(row => row.slot === "primary") ? "Bài khác" : "Bài luyện thêm"} · {extras.length}</summary>
        <ul>{extras.map(row => <li key={row.id}><RouteLink route={{ view: "lesson", id: row.id }} go={go} className={pencilLink}>{row.title}</RouteLink>
          {row.minutes ? <span className={pencil}> · {row.minutes} phút</span> : null}</li>)}</ul></details>}
      {canRequest && <div className="mt-auto pt-3">
        {subject.learningPurpose==="language" && language ? <>
          <SkillPlanRequest key={subject.id} subjectId={subject.id} onSaved={refresh} />
          {book.adaptive && <AdaptiveRequests initial={requests} subjectId={subject.id} learner={learner} go={go} onSaved={refresh} personalOnly />}
        </> : book.adaptive ? <AdaptiveRequests initial={requests} subjectId={subject.id} learner={learner} go={go} onSaved={refresh} />
          : !open.length && <NewLessonRequest initial={requests} subjectId={subject.id} onOpen={id => { void refresh(); go({ view: "lesson", id }); }} />}
      </div>}
      {!learner && selected && <details className="mt-2">
        <summary className="lh-text-button cursor-pointer">Tuỳ chọn bài</summary>
        <button type="button" className={buttonClass("secondary","lh-cta")} disabled={snoozing}
          onClick={() => void snooze(selected.id)}>{words.action.later}</button>
        {snoozeError && <p role="alert">{snoozeError}</p>}
      </details>}
    </section>;
}
