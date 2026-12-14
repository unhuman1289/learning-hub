"use client";
import { renderEmphasis } from "../inline-emphasis";
import type { TutorTurn } from "../../../lib/contracts/tutor";
import { Stamp } from "../../../components/notebook/paper";
import { useEffect, useState, type ReactNode } from "react";
import type { LessonSummaryData } from "../../../lib/lesson-v2/summary";
import { apiJson, learnerQuery } from "../api";
import { pencil, RedPen, skillLabel } from "../paper-bits";
import { buttonClass } from "../ui";
import type { Route } from "../use-route";
import { assessmentMessage, type SubmissionView } from "../lesson-v2/feedback";
import type { ItemView } from "../../../lib/lesson-v2/store";
import type { DraftAnswers } from "../../../lib/lesson-v2/actions";
import { hasLessonAnswer } from "../../../lib/lesson-v2/answer";
import { summaryScore, summaryState } from "../../../lib/lesson-v2/summary-state";
import { feedbackForItems } from "../../../lib/feedback-history";
import { words } from "../words";
import { SubmissionDate } from "./submission-date";
import type { TodayItem } from "../../../lib/today";

export function LessonSummary({ lessonId, subjectId, learner, waiting, pending, readOnly, progressKey, onQuestion, completed = true, justCompleted = false, go, submission, finish, children, items, answers, history, offlinePending, workError, journeyRoute }: {
  lessonId: string; learner: string | null; waiting: boolean; pending: boolean; readOnly: boolean; progressKey?: string; onQuestion?: (id: string) => void;
  items: ItemView[]; answers: DraftAnswers; history: SubmissionView[]; offlinePending: boolean; workError?: string; journeyRoute?: Extract<Route,{view:"journey"}>;
  completed?: boolean; justCompleted?: boolean; subjectId: string; go: (route: Route) => void; submission: ReactNode; finish: (primary: boolean) => ReactNode; children: ReactNode;
}) {
  const [data, setData] = useState<LessonSummaryData | null>(null), [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const [nextError, setNextError] = useState("");
  async function openNext() {
    if (journeyRoute) { go(journeyRoute); return; }
    setOpening(true);
    setNextError("");
    try {
      const { items } = await apiJson<{ items: TodayItem[] }>("/api/today" + learnerQuery(learner));
      const next = items.find(item => item.subjectId === subjectId && !item.speakingSuspended && ((item.journey && item.lessonId!==lessonId) || item.speakingId || item.lessonId && item.lessonId !== lessonId));
      go(next?.journey ? {view:"journey",id:next.id} : next?.speakingId ? {view:"speaking",id:next.speakingId} : next?.lessonId
        ? { view: "lesson", id: next.lessonId, correction: next.category === "correction" ? true : undefined }
        : { view: "book", id: subjectId, page: "hom-nay" });
    } catch (cause) {
      setNextError((cause as Error).message);
    } finally {
      setOpening(false);
    }
  }
  const url = `/api/lessons/${lessonId}/summary${learnerQuery(learner)}`;
  useEffect(() => {
    let live = true;
    apiJson<{summary: LessonSummaryData}>(url).then(({summary}) => { if (live) { setData(summary); setError(""); } })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [url, waiting, progressKey, offlinePending]);
  const needsWork = data && (data.needsCorrection > 0 || data.unanswered > 0 || data.incomplete > 0);
  const entries = items.map(item => feedbackForItems(history, [item.id])[0]);
  const results = entries.map(entry => entry?.attempts[0]);
  const answeredItems = items.map(item => !!answers[item.id]?.attachmentIds?.length ||
    hasLessonAnswer(item.input, answers[item.id]?.answer ?? "", item.input === "code" ? item.starter : undefined));
  const blanks = items.filter((item, index) => !results[index] && !item.revealed.solutionSeen && !answeredItems[index]);
  const answeredCount = answeredItems.filter(Boolean).length;
  const result = summaryState(results, waiting);
  const gradedCount = results.filter(a => !!a?.result).length;
  const corrections = result.corrections.map(i => items[i].id);
  const graded = result.graded;
  const correctNext = !readOnly && !completed && !submission && !waiting && corrections[0];
  return (
    <section aria-label="Tổng kết bài">
      <h1 tabIndex={-1} data-lesson-heading className="mb-3 font-print text-4xl leading-tight">Tổng kết bài</h1>
      {offlinePending && <p role="alert" className="my-5 rounded bg-[#f5ebd8] px-3 py-2 text-[#5e3f0e]">Mất mạng nên chưa xác nhận được lượt nộp. Khi có mạng, lượt nộp sẽ được kiểm tra lại.</p>}
      {!offlinePending && error && <p role="alert">{error}</p>}
      {!offlinePending && !data && !error && <p role="status" className={pencil}>Đang đọc tổng kết…</p>}
      {data && <>
        {data.submission && <SubmissionDate {...data.submission} />}
        {!history.length && <p>Đã làm {answeredCount}/{items.length} câu. {answeredCount < items.length ? "Vẫn còn câu trống; bạn vẫn có thể nộp." : ""}</p>}
        {waiting && <p className="font-hand text-lg text-muted-paper">{results.filter(a => !!a?.result).length} câu đã có kết quả.</p>}
        {graded && <p className="font-hand text-lg text-muted-paper">Đã có kết quả bài làm.</p>}
        {graded && <p className="font-hand text-3xl text-brick">{summaryScore(result.correct, gradedCount, items.length, blanks.length)}</p>}
        {completed && <Stamp label={needsWork ? "Cố lên!" : data.pending || data.solutionsSeen ? "Đã học" : "Giỏi lắm!"}
          className={needsWork ? "border-warn! text-warn!" : undefined} pressed={justCompleted} />}
        <ul aria-label="Từng câu" className="divide-y divide-rule">
          {items.map((item, index) => {
            const attempt = results[index];
            const answered = answeredItems[index];
            const mark = attempt?.result === "correct" ? "ĐÚNG" : attempt?.result === "incorrect" || attempt?.result === "partial" ? "SỬA LẠI" : attempt ? "· · ·" : answered ? "✓" : "–";
            const comment = attempt?.feedback || (attempt ? (attempt.result ? "Đã chấm" :
              assessmentMessage(attempt.assessment_state) ?? "Chờ lời phê") : answered ? "Đã làm" : "Chưa làm");
            return <li key={item.id}><button type="button" onClick={() => onQuestion?.(item.id)} className="flex min-h-11 w-full flex-wrap items-baseline gap-x-3 gap-y-1 py-2 text-left focus-visible:outline-2 focus-visible:outline-accent-paper">
              <span className="shrink-0 font-hand text-xl">Câu {index + 1}</span>
              <span className={"rounded border px-2 font-hand text-lg leading-tight " + (mark === "ĐÚNG" ? "border-[#6d8a62] text-[#4f6b45]" : mark === "SỬA LẠI" ? "border-brick text-brick" : "border-rule text-muted-paper")}>{mark}</span>
              <span className="basis-full text-sm leading-normal">{renderEmphasis(comment)}</span>
            </button></li>;
          })}
        </ul>
        <p className={pencil}>{data.minutes} phút học sổ này hôm nay{data.hintsUsed ? ` · ${data.hintsUsed} lần xem gợi ý` : ""}.</p>
        {data.needsPractice.length > 0 && <p>Nên luyện thêm: {data.needsPractice.map(skillLabel).join(", ")}.</p>}
        {data.comments.map(comment => <RedPen key={comment} className="mt-7">{renderEmphasis(comment)}</RedPen>)}
        {learner !== null && !!data.tutorTurns?.length && <section aria-label="Nhận xét của gia sư" className="mt-7">
          <h2 className="font-hand text-xl">Nhận xét của gia sư</h2>
          <ul className="space-y-3">
            {data.tutorTurns.map(turn => <li key={turn.id} className="break-words">
              <p className="whitespace-pre-wrap">{turn.question}</p>
              <RedPen>{renderEmphasis(turn.answer ?? tutorStatus[turn.status])}</RedPen>
            </li>)}
          </ul>
        </section>}
      </>}
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {(pending || !waiting) && submission}
        {!pending && !completed && waiting && <p role="status" className={pencil}>{words.status.grading}</p>}
        {correctNext && <button type="button" className={buttonClass("primary","lh-glass-control")} onClick={() => onQuestion?.(correctNext)}>
          Sửa bài<span className="sr-only"> · Làm lại {corrections.length} câu cần sửa</span>
        </button>}
        {(completed || !!journeyRoute && !!history.length && !pending) && <button type="button" disabled={opening} className={buttonClass(submission || !completed ? "secondary" : "primary","lh-glass-control")} onClick={() => void openNext()}>
          {journeyRoute ? "Tiếp tục tình huống" : opening ? "Đang tìm bài…" : "Bài tiếp theo"}
        </button>}
        {finish(!submission && !correctNext)}
      </div>
      {workError && <p role="alert" className="mt-2 text-brick">{workError}</p>}
      {children}
      {nextError && <p role="alert" className="mt-2 text-brick">{nextError}</p>}
    </section>
  );
}

const tutorStatus: Record<TutorTurn["status"], string> = {
  queued: "Đang chờ gia sư.",
  streaming: "Gia sư đang trả lời.",
  answered: "Đã trả lời.",
  failed: "Chưa trả lời được câu hỏi.",
  blocked: "Không hiển thị gợi ý cho lượt này.",
};
