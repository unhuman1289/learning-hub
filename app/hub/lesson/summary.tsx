"use client";
import { renderEmphasis } from "../inline-emphasis";
import { ChevronRight } from "lucide-react";
import type { TutorTurn } from "../../../lib/contracts/tutor";
import { Stamp } from "../../../components/notebook/paper";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LessonSummaryData } from "../../../lib/lesson-v2/summary";
import { apiJson, learnerQuery } from "../api";
import { pencil, RedPen, skillLabel } from "../paper-bits";
import { buttonClass } from "../ui";
import type { Route } from "../use-route";
import { assessmentMessage, type SubmissionView } from "../lesson-v2/feedback";
import type { ItemView } from "../../../lib/lesson-v2/store";
import type { DraftAnswers } from "../../../lib/lesson-v2/actions";
import { hasReaderAnswer } from "../../../lib/lesson-v2/answer";
import { summaryScore, summaryState } from "../../../lib/lesson-v2/summary-state";
import { feedbackForItems } from "../../../lib/feedback-history";
import { SubmissionDate } from "./submission-date";
import { notebookActions } from "../notebook/action-adapter";
import { sameNotebookAction, type NotebookAction } from "../notebook/next-action";
import { readNotebookActionsData } from "../notebook/use-book";

export function LessonSummary({ lessonId, subjectId, ownerId, drafts, learner, waiting, pending, readOnly, progressKey, onQuestion, completed = true, justCompleted = false, go, submission, finish, children, items, answers, savedAnswers, history, unsubmittedIds, uncertain, offlinePending, workError, journeyRoute, notebookOrigin }: {
  lessonId: string; ownerId: string; drafts: Record<string, string>; learner: string | null; waiting: boolean; pending: boolean; readOnly: boolean; progressKey?: string; onQuestion?: (id: string) => void;
  items: ItemView[]; answers: DraftAnswers; savedAnswers: DraftAnswers; history: SubmissionView[]; unsubmittedIds: string[]; offlinePending: boolean; uncertain: boolean; workError?: string; journeyRoute?: Extract<Route,{view:"journey"}>; notebookOrigin?: Extract<Route,{view:"book"}>;
  completed?: boolean; justCompleted?: boolean; subjectId: string; go: (route: Route) => void; submission: ReactNode; finish: (primary: boolean) => ReactNode; children: ReactNode;
}) {
  const [data, setData] = useState<LessonSummaryData | null>(null), [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const [nextError, setNextError] = useState("");
  const [next, setNext] = useState<NotebookAction>();
  const [nextReady, setNextReady] = useState(false);
  const nextRequest = useRef<AbortController | null>(null);
  const inJourney = !!journeyRoute;
  useEffect(() => {
    if (!completed || inJourney) return;
    const controller = new AbortController();
    nextRequest.current = controller;
    void readNotebookActionsData(subjectId, ownerId, learner, controller.signal).then(book => {
      if (controller.signal.aborted) return;
      const plan = book.assignmentPlan ?? book.languagePlan ?? book.book.nightly;
      setNext(notebookActions(book, ownerId, learner, drafts, plan, lessonId, readOnly).primary);
      setNextReady(true);
      setOpening(false);
      setNextError("");
    }).catch(() => {
      if (!controller.signal.aborted) {
        setOpening(false);
        setNextError("Chưa tìm được bài tiếp theo.");
      }
    });
    return () => nextRequest.current?.abort();
  }, [completed, drafts, inJourney, learner, lessonId, ownerId, readOnly, subjectId]);

  async function openNext() {
    if (journeyRoute) { go(journeyRoute); return; }
    nextRequest.current?.abort();
    const controller = new AbortController();
    nextRequest.current = controller;
    setOpening(true);
    setNextError("");
    try {
      const book = await readNotebookActionsData(subjectId, ownerId, learner, controller.signal);
      const plan = book.assignmentPlan ?? book.languagePlan ?? book.book.nightly;
      const confirmed = notebookActions(book, ownerId, learner, drafts, plan, lessonId, readOnly).primary;
      setNext(confirmed);
      setNextReady(true);
      if (sameNotebookAction(next, confirmed) && nextReady) {
        go(confirmed?.route ?? notebookOrigin ?? {view:"book", id:subjectId, page:"hom-nay"});
      } else {
        setNextError("Việc tiếp theo đã được cập nhật. Hãy chọn lại.");
      }
    } catch (cause) {
      if (!controller.signal.aborted) setNextError((cause as Error).message);
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }
  const url = `/api/lessons/${lessonId}/summary${learnerQuery(learner)}`;
  useEffect(() => {
    let live = true;
    apiJson<{summary: LessonSummaryData}>(url).then(({summary}) => { if (live) { setData(summary); setError(""); } })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [url, waiting, progressKey, offlinePending]);
  const entries = items.map(item => feedbackForItems(history, [item.id])[0]);
  const results = entries.map(entry => entry?.attempts[0]);
  const questionRows = items.map((item, index) => ({ item, index, answered: hasReaderAnswer(item, answers[item.id], savedAnswers[item.id]?.attachmentIds ?? []) }))
    .filter(({ item }) => item.flag !== "item_void");
  const unansweredCount = questionRows.filter(row => !row.answered).length;
  const answeredCount = questionRows.length - unansweredCount;
  const solutionsSeen = questionRows.filter(({ item }) => item.revealed.solutionSeen).length;
  const result = summaryState(results, waiting);
  const latestSubmission = history[0];
  const latestAttempts = latestSubmission?.attempts ?? [];
  const submittedResult = summaryState(latestAttempts, waiting);
  const partialCount = latestAttempts.filter(attempt => attempt.result === "partial").length;
  const ungradable = latestAttempts.filter(attempt => attempt.result === "ungradable").length;
  const needsWork = data && (data.needsCorrection > 0 || data.unanswered > 0 || data.incomplete > 0 || ungradable > 0);
  const submittedGraded = latestAttempts.filter(attempt => !!attempt.result && attempt.result !== "ungradable").length;
  const gradedCount = results.filter(attempt => !!attempt?.result && attempt.result !== "ungradable").length;
  const corrections = result.corrections.map(i => items[i].id);
  const waitingForStart = results.some((attempt, index) => !attempt?.result &&
    (attempt?.assessment_state === "handoff" || entries[index]?.job_status === "queued"));
  const correctNext = !readOnly && !completed && !submission && !waiting && corrections[0];
  return (
    <section aria-label="Tổng kết bài">
      <h1 tabIndex={-1} data-lesson-heading className="mb-3 font-print text-4xl leading-tight">
        {submittedResult.graded ? "Kết quả bài làm" : !history.length && !pending && unansweredCount ? `Còn ${unansweredCount} câu trống` : "Tổng kết bài"}
      </h1>
      {offlinePending && <p role="alert" className="my-5 rounded bg-[#f5ebd8] px-3 py-2 text-[#5e3f0e]">Mất mạng nên chưa xác nhận được lượt nộp. Khi có mạng, lượt nộp sẽ được kiểm tra lại.</p>}
      {!offlinePending && uncertain && <p role="status">Chưa xác nhận được lượt nộp. Hãy kiểm tra lượt này trước khi thử nộp lại.</p>}
      {!offlinePending && error && <p role="alert">{error}</p>}
      {!offlinePending && !data && !error && <p role="status" className={pencil}>Đang đọc tổng kết…</p>}
      {data?.submission && <SubmissionDate {...data.submission} />}
      <p>Đã trả lời {answeredCount}/{questionRows.length} câu.{solutionsSeen > 0 && ` Đã xem đáp án của ${solutionsSeen} câu.`}</p>
      {!!history.length && !pending && !!unsubmittedIds.length && <p>{unsubmittedIds.length} câu có thay đổi chưa nộp.</p>}
      {waiting && <p className="font-hand text-lg text-muted-paper">{gradedCount} câu đã có kết quả.</p>}
      {submittedResult.graded && <p className="font-hand text-lg text-muted-paper">{unsubmittedIds.length ? "Kết quả lượt đã nộp." : "Đã có kết quả bài làm."}</p>}
      {submittedResult.graded && <p className="font-hand text-3xl text-brick">{summaryScore(submittedResult.correct, submittedGraded, latestAttempts.length, 0, ungradable, partialCount)}</p>}
      {completed && data && <Stamp label={needsWork ? "Cố lên!" : data.pending || data.solutionsSeen ? "Đã học" : "Giỏi lắm!"}
        className={needsWork ? "border-warn! text-warn!" : undefined} pressed={justCompleted} />}
      <ul aria-label="Từng câu" className="divide-y divide-rule">
        {[...questionRows].sort((a, b) => Number(a.answered) - Number(b.answered)).map(({item, index, answered}) => {
          const attempt = results[index];
          const changed = !!attempt && unsubmittedIds.includes(item.id);
          const mark = attempt?.result === "correct" ? "ĐÚNG" : attempt?.result === "incorrect" || attempt?.result === "partial" ? "SỬA LẠI" : attempt ? "· · ·" : answered ? "✓" : "–";
          const earlier = !!attempt && entries[index]?.id !== latestSubmission?.id;
          const comment = changed ? "Có bản sửa chưa nộp" : attempt?.feedback || (attempt ? (attempt.result ? "Đã chấm" :
            assessmentMessage(attempt.assessment_state, entries[index]?.job_status) ?? "Chờ lời phê") :
            item.revealed.solutionSeen ? "Đã xem đáp án" : answered ? "Đã trả lời" : "Chưa trả lời");
          return <li key={item.id}><button type="button" onClick={() => onQuestion?.(item.id)} className="reader-summary-jump min-h-11 w-full py-3 text-left focus-visible:outline-2 focus-visible:outline-accent-paper">
            <span className="min-w-0 font-hand text-xl">Câu {index + 1} · {shortQuestion(item.prompt)}</span>
            <span className="min-w-0 text-sm leading-normal [overflow-wrap:anywhere]">
              {earlier && "Lượt trước · "}{attempt?.result && mark !== "· · ·" && <strong>{mark} · </strong>}{renderEmphasis(comment)}
            </span>
            <ChevronRight className="reader-summary-arrow" size={18} aria-hidden />
          </button></li>;
        })}
      </ul>
      {data && <>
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
        {!pending && !completed && waiting && <p role="status" className={pencil}>
          Đã nhận bài · {waitingForStart ? "Chờ chấm" : "Đang chấm"}
        </p>}
        {correctNext && <button type="button" className={buttonClass("primary","lh-glass-control")} onClick={() => onQuestion?.(correctNext)}>
          Sửa câu chưa đúng<span className="sr-only"> · Làm lại {corrections.length} câu cần sửa</span>
        </button>}
        {(completed || !!journeyRoute && !!history.length && !pending) && <button type="button" disabled={opening || !inJourney && !nextReady && !nextError} data-notebook-next={!inJourney || undefined} className={buttonClass(submission || !completed ? "secondary" : "primary","lh-glass-control")} onClick={() => void openNext()}>
          {journeyRoute ? "Tiếp tục tình huống" : opening ? "Đang kiểm tra…" :
            !nextReady ? "Kiểm tra bài tiếp theo" : next ? next.label + " · " + next.item.title : "Về sổ"}
        </button>}
        {finish(!submission && !correctNext && !completed)}
      </div>
      {workError && <p role="alert" className="mt-2 text-brick">{workError}</p>}
      {children}
      {nextError && <p role="alert" className="mt-2 text-brick">{nextError}</p>}
    </section>
  );
}

function shortQuestion(prompt: string) {
  const clean = prompt.trim().replace(/\s+/gu, " ");
  return clean.length <= 60 ? clean : clean.slice(0, 60).replace(/\s+\S*$/u, "") + "…";
}

const tutorStatus: Record<TutorTurn["status"], string> = {
  queued: "Đang chờ gia sư.",
  streaming: "Gia sư đang trả lời.",
  answered: "Đã trả lời.",
  failed: "Chưa trả lời được câu hỏi.",
  blocked: "Không hiển thị gợi ý cho lượt này.",
};
