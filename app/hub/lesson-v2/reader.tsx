"use client";

import { lazy, Suspense, useEffect, useState } from "react";
const Tutor = lazy(() => import("../lesson/tutor"));
import { feedbackForItems } from "../../../lib/feedback-history";
import { formatChemicalText, isChemistryNotebook } from "../../../lib/chemistry";
import { hasLessonAnswer } from "../../../lib/lesson-v2/answer";
import { waitingForFeedback, useLessonSession, type Lesson } from "../lesson/use-session";
import { LessonFlow } from "../lesson/flow";
import { lessonPositions, readLessonPosition, saveLessonPosition } from "../lesson/position";
import { lessonGroups } from "../lesson/groups";
import { LessonItem } from "../lesson/item";
import { ListeningBrowserNotice, useListeningSettings } from "../lesson/listening";
import { recordPlay, type ListeningAudio } from "../lesson/listen-api";
import { LessonSummary } from "../lesson/summary";
import { Book } from "../notebook/book";
import { PaperConfirm } from "../paper-confirm";
import { pencil, pencilLink, shortDay } from "../paper-bits";
import { buttonClass } from "../ui";
import { words } from "../words";
import type { StudyDay } from "../../../lib/study-sql";
import type { Route } from "../use-route";
import type { Drafts } from "../lesson-page";
import { assessmentMessage, Feedback, type SubmissionView } from "./feedback";
import { knowledgeBlocks } from "./figures";
import { sheetBlocks } from "./sheet";
import { LessonReflection } from "./reflection";

if (typeof performance !== "undefined") performance.mark("f3:reader-evaluated");

function LocalAnswers({ answers }: { answers: import("../../../lib/lesson-v2/actions").DraftAnswers }) {
  const entries = Object.entries(answers);
  if (!entries.length) return <p>Chưa có câu trả lời.</p>;
  return <dl className="my-2 space-y-2">
    {entries.map(([id, value]) => <div key={id}>
      <dt className="font-hand">Câu {id.replace(/^i/, "")}</dt>
      <dd className="whitespace-pre-wrap break-words">{value.answer}</dd>
      {!!value.attachmentIds?.length && <dd>{value.attachmentIds.length} ảnh đính kèm</dd>}
    </div>)}
  </dl>;
}

export function LessonReader({
  id, ownerId, correction = false, learner, drafts, onLoaded, onClosed, onCompleted, go, returnTo,
}: {
  id: string;
  ownerId: string;
  learner: string | null;
  drafts: Drafts;
  correction?: boolean;
  onLoaded?: (id: string, subject: string, study: StudyDay) => void;
  onClosed?: (id: string) => void;
  returnTo?: Route;
  go: (route: Route) => void;
  onCompleted?: () => Promise<void>;
}) {
  performance.mark("f3:reader-render-start");
  const session = useLessonSession({ id, ownerId, learner, drafts, onLoaded, onClosed, onCompleted });
  const { lesson, answers, history, readonly, busy, pending, error, feedbackError, state } = session;
  const [grouped, setGrouped] = useState(false);
  const [repairing, setRepairing] = useState<string | null>(null);
  useEffect(() => {
    if (!session.hadPrefetch) return;
    let idle = 0;
    let secondFrame = 0;
    const frame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        idle = window.requestIdleCallback ? window.requestIdleCallback(() => setGrouped(true)) : window.setTimeout(() => setGrouped(true), 0);
      });
    });
    return () => { cancelAnimationFrame(frame); cancelAnimationFrame(secondFrame); if (window.cancelIdleCallback) window.cancelIdleCallback(idle); else clearTimeout(idle); };
  }, [session.hadPrefetch]);
  const hasListening = lesson?.items.some(item => !!item.audio) ?? false;
  const settings = useListeningSettings(ownerId, hasListening && !readonly && !session.verification);
  const [listeningPlays, setListeningPlays] = useState<Record<string, number>>({});
  const [savingPlays, setSavingPlays] = useState<string[]>([]);
  const [uploadingPhotos, setUploadingPhotos] = useState<string[]>([]);
  const recovery = session.verification && <div className="mx-auto max-w-4xl px-3 py-2">
    {error && <p role="alert" className="text-brick">{error}{lesson && session.verification==="failed" && " Chưa xác nhận được bài đã lưu, bản đang xem chỉ để đọc."}</p>}
    {(session.localWork || pending) && <details open className="my-2 bg-paper p-3">
      <summary className="font-hand text-xl">{pending ? "Lượt nộp còn trên máy này" : "Bài làm còn trên máy này"}</summary>
      {session.localWork && <LocalAnswers answers={session.localWork} />}
    </details>}
    {session.verification === "failed" && <button className={pencilLink} onClick={session.retryReader}>Thử kết nối lại</button>}
  </div>;
  if (!lesson) return <>{!error && <p role="status" className="mx-auto max-w-4xl p-6">Đang mở bài…</p>}{recovery}</>;
  if (!session.verification && session.workChoices.length) return <Book id={lesson.subjectId} title={lesson.subjectTitle || lesson.title} page="lesson" go={go} returnTo={returnTo} focusedLesson>
    <section className="bg-paper p-3">
      <h1 className="font-hand text-xl">Chọn bản bài làm</h1>
      {session.workChoices.map(({ key, local, queued }, index) => {
        const work = local?.answers ?? queued?.answers;
        return <details key={key} className="my-2">
          <summary className="font-hand text-lg">{queued ? "Lượt nộp" : "Bản trên máy này"} {index + 1}</summary>
          {work && <LocalAnswers answers={work} />}
          <button type="button" className={pencilLink} onClick={() => session.chooseWork(key)}>Mở bản này</button>
        </details>;
      })}
      <button type="button" className={pencilLink} onClick={() => session.chooseWork()}>Mở bản đã lưu</button>
    </section>
  </Book>;

  const formatText = isChemistryNotebook(lesson.subjectTitle ?? "") ? formatChemicalText : (text: string) => text;
  const subject = lesson.subjectTitle || lesson.title;
  const frozen = readonly || !!lesson.completedAt || !!session.verification;
  const answered = new Set(history.flatMap(submission => submission.attempts.map(attempt => attempt.item_id)));
  const hasAnswer = (item: Lesson["items"][number]) => {
    const answer = answers[item.id]?.answer ?? "";
    return !!answers[item.id]?.attachmentIds?.length ||
      hasLessonAnswer(item.input, answer, item.input === "code" ? item.starter : undefined);
  };
  const hasUnsubmittedWork = lesson.items.some(item => {
    const previous = feedbackForItems(history, [item.id])[0]?.attempts[0];
    const answer = answers[item.id]?.answer ?? "";
    if (item.revealed.solutionSeen && (previous?.support !== "solution" || previous.answer !== answer)) return true;
    return hasAnswer(item) && (!previous || previous.answer !== answer ||
      JSON.stringify(previous.attachmentIds ?? []) !== JSON.stringify(answers[item.id]?.attachmentIds ?? []));
  });
  const repairIndex = lesson.items.findIndex(item => {
    if (!hasAnswer(item) && !item.revealed.solutionSeen) return false;
    const submission = feedbackForItems(history, [item.id])[0];
    const attempt = submission?.attempts[0];
    return attempt?.assessment_state === "incomplete" ||
      (attempt?.assessment_state === undefined && attempt?.status === "pending" && !waitingForFeedback(submission));
  });
  const canRetryGrading = repairIndex >= 0;
  const repairAttempt = canRetryGrading ? feedbackForItems(history, [lesson.items[repairIndex].id])[0]?.attempts[0]?.id : undefined;
  const showRepair = !!repairAttempt && repairing !== repairAttempt && !hasUnsubmittedWork && !pending && !session.waitingForGrade;
  const blankCount = lesson.items.filter(item => !answered.has(item.id) && !item.revealed.solutionSeen && !hasAnswer(item)).length;
  const showSubmit = !readonly && (pending || (!lesson.completedAt && (!history.length || hasUnsubmittedWork || canRetryGrading)));
  const confirmFinish = session.confirmFinish && !busy && !pending;
  const correctionIndex = correction ? lesson.items.findIndex(item =>
    ["incorrect", "partial"].includes(feedbackForItems(history, [item.id])[0]?.attempts[0]?.result ?? "")) : -1;
  const positions = lessonPositions(lesson.items);
  const remember = session.verification ? undefined : (position: string) => saveLessonPosition(ownerId, learner, id, position, correction);
  const summaryIndex = lesson.items.length + 1;
  const fromJourney = returnTo?.view==="journey";
  const initialItem = () => {
    if (lesson.completedAt || pending) return summaryIndex;
    const correctionOnly = correctionIndex >= 0 && !hasUnsubmittedWork;
    if (lesson.assignment && !correctionOnly && !history.length && Object.keys(lesson.draft).length) {
      const next = lesson.items.findIndex(item =>
        !lesson.draft[item.id]?.answer?.trim() && !lesson.draft[item.id]?.attachmentIds?.length && !item.revealed.solutionSeen);
      return next>=0 ? next+1 : summaryIndex;
    }
    const restored = readLessonPosition(ownerId, learner, id, positions, correctionOnly);
    if (restored !== undefined) return restored;
    if (correctionOnly) return correctionIndex + 1;
    const draftIndex = lesson.items.findIndex(item => {
      const previous = feedbackForItems(history, [item.id])[0]?.attempts[0];
      return hasAnswer(item) && (!previous || previous.answer !== (answers[item.id]?.answer ?? "") ||
        JSON.stringify(previous.attachmentIds ?? []) !== JSON.stringify(answers[item.id]?.attachmentIds ?? []));
    });
    if (draftIndex >= 0) return draftIndex + 1;
    if (answered.size || lesson.items.some(item => item.revealed.solutionSeen)) {
      const firstUnanswered = lesson.items.findIndex(item => !item.revealed.solutionSeen && !answered.has(item.id));
      return firstUnanswered >= 0 ? firstUnanswered + 1 : summaryIndex;
    }
    return !fromJourney && session.hadPrefetch && lesson.items.length ? 1 : 0;
  };
  const canFinish = !readonly && (lesson.completedAt || (history.length > 0 && !hasUnsubmittedWork && !session.waitingForGrade));
  const reflection = !session.verification && !learner && lesson.completedAt
    ? history.find(entry => entry.attempts.length > 0 && entry.attempts.every(attempt => attempt.result))
    : undefined;
  const hasMaterials = lesson.sheet || lesson.sections.length || lesson.diagram || lesson.knowledge?.length || lesson.sources.length;
  const materials = !!hasMaterials && <details className="mb-5" data-lesson-notes>
    <summary className="min-h-11 cursor-pointer content-center font-hand text-xl text-accent-paper">Tài liệu bài học</summary>
    <LessonNotes lesson={lesson} formatText={formatText} />
  </details>;
  const workError = !session.verification ? error : "";
  const comparison = !session.verification && session.conflict?.canResolve ? session.conflict : null;

  performance.mark("f3:reader-render-ready");
  return <Book id={lesson.subjectId} title={subject} page="lesson" go={go} returnTo={returnTo} focusedLesson>
    {session.offline && <p role="status" className="mb-1 bg-[#f5ebd8] px-3 py-1 text-sm text-[#6e4a10]">Mất mạng</p>}
    {session.verification === "loading" && <p role="status" className="mb-1 text-sm text-oak-ink">Đang cập nhật…</p>}
    {readonly && <p className="mb-1 font-hand text-lg text-oak-ink">Bạn đang xem bài của người học.</p>}
    {feedbackError && <p role="alert" className="mb-1 bg-paper px-3 py-2 text-ink-paper">
      {feedbackError} <button onClick={() => void session.refreshFeedback()} className={pencilLink}>{words.action.retry}</button>
    </p>}
    {recovery}
    {session.completionNotice && <p role="status" className="mb-1 bg-paper px-3 py-2 text-ink-paper">{session.completionNotice}</p>}
    {comparison && workError && <p role="alert" className="mb-1 bg-paper px-3 py-2 text-brick">{workError}</p>}
    {comparison && <details className="mb-2 bg-paper p-3">
      <summary className="font-hand text-xl">So sánh hai bản bài làm</summary>
      <h3 className="font-hand text-lg">Trên máy này</h3>
      <LocalAnswers answers={answers} />
      <h3 className="font-hand text-lg">Bản đã lưu</h3>
      <LocalAnswers answers={comparison.remote.draft} />
      <div className="flex flex-wrap gap-x-4">
        <button type="button" className={pencilLink} disabled={busy}
          onClick={() => window.confirm("Dùng bản trên máy này thay bản đã lưu?") && session.resolveConflict(true)}>Dùng bản trên máy này</button>
        <button type="button" className={pencilLink} disabled={busy}
          onClick={() => window.confirm("Bỏ bản đang giữ trên máy này?") && session.resolveConflict(false)}>Dùng bản đã lưu</button>
      </div>
    </details>}
    {hasListening && <ListeningBrowserNotice />}
    <LessonFlow key={session.verification ? "preview" : "verified"} initialItem={initialItem} positions={positions} onPosition={remember} groups={session.hadPrefetch && !grouped ? lesson.items.map((_, i) => [i + 1]) : lessonGroups(lesson.items)} count={lesson.items.length} subject={subject} materials={materials}
      locked={busy || uploadingPhotos.length > 0 || !!session.verification || (session.hadPrefetch && !grouped)} status={state} hint={session.pageEdgeHint} onHintSeen={session.pageEdgeHintSeen}
      workError={comparison ? "" : workError}
      tutor={!frozen && lesson.items.length ? current => <Suspense fallback={null}><Tutor lessonId={id} items={lesson.items.map(item=>item.id)} number={current} /></Suspense> : undefined} page={(index, jump, active) => {
        if (index === 0) return <>
          <h1 tabIndex={-1} data-lesson-heading className="font-print text-4xl leading-tight">{lesson.title}</h1>
          {lesson.assignment && <p className="mt-3">{lesson.assignment.situation}</p>}
          <p className="mt-3">{lesson.assignment?.objective ?? lesson.objective}</p>
          <p className={pencil}>{lesson.estMinutes ? `${lesson.estMinutes} phút · ` : ""}{lesson.why}</p>
          {lesson.template === "reading" || fromJourney || lesson.assignment ? <LessonNotes lesson={lesson} formatText={formatText} /> : materials}
        </>;
        if (index === summaryIndex && session.verification) return <h1 className="font-print text-4xl">Tổng kết bài</h1>;
        if (index === summaryIndex) return <>
          <LessonSummary offlinePending={session.offline && pending} workError={comparison ? "" : workError} items={lesson.items} answers={answers} history={history} lessonId={id} subjectId={lesson.subjectId} learner={learner} waiting={session.waitingForGrade} pending={pending} readOnly={readonly} go={go} journeyRoute={returnTo?.view==="journey" ? returnTo : undefined}
            onQuestion={itemId => {
              const itemIndex = lesson.items.findIndex(item => item.id === itemId);
              if (itemIndex >= 0) jump(itemIndex + 1);
            }}
            progressKey={history.map(entry => entry.id + ":" + entry.job_status + ":" + entry.attempts.map(a => a.assessment_state + ":" + a.result + ":" + a.feedback).join("~")).join(",") + "|" + lesson.items.filter(item => item.revealed.solutionSeen).map(item => item.id).join(",")}
            completed={!!lesson.completedAt} justCompleted={session.justCompleted}
            submission={showSubmit && !session.conflict?.canResolve && session.conflict?.reason !== "lesson_completed" && <button type="button" className={buttonClass(confirmFinish || !!lesson.completedAt ? "secondary" : "primary")} disabled={busy || !!session.verification || (session.waitingForGrade && !pending) || savingPlays.length > 0}
                onClick={() => {
                  if (showRepair && !pending) { setRepairing(repairAttempt); jump(repairIndex + 1); }
                  else void session.submit(!!session.conflict);
                }}>
                {pending ? session.conflict ? "Kiểm tra lượt nộp" : "Thử nộp lại" : showRepair ? "Sửa bài" : "Nộp bài"} <span aria-hidden="true">→</span>
            </button>}
            finish={primary => canFinish && (!pending || !!lesson.completedAt) && <button type="button" className={buttonClass(lesson.completedAt ? "ghost" : primary && !confirmFinish ? "primary" : "secondary")}
                disabled={busy || !!session.verification} onClick={() => void session.complete().then(done => { if (done === false) jump(0); })}>
                {lesson.completedAt ? words.action.reopen : words.action.finish}
              </button>}>
            {(lesson.assignment?.output || lesson.output) && <p>{words.place.product} · {lesson.assignment?.output ?? lesson.output}</p>}
          </LessonSummary>
          <PaperConfirm open={confirmFinish}
            message={blankCount ? `Còn ${blankCount} câu chưa làm. Bạn vẫn muốn đánh dấu xong bài này?` : `Còn ${session.unanswered} câu chưa nộp. Bạn vẫn muốn đánh dấu xong bài này?`} confirmLabel={words.action.finish}
            onCancel={() => session.setConfirmFinish(false)} onConfirm={() => void session.complete(true)} />
          {reflection && <LessonReflection key={id} submissionId={reflection.id} lessonId={id} />}
        </>;

        const item = lesson.items[index - 1];
        const step = lesson.assignment?.steps.find(step=>step.itemIds.includes(item.id));
        const [current, ...previous] = feedbackForItems(history, [item.id]);
        const latest = current?.attempts[0];
        const awaiting = waitingForFeedback(current);
        const value = answers[item.id] ?? { answer: item.input === "code" ? item.starter : "" };
        const nextAudio: ListeningAudio | undefined = lesson.items[index]?.audio;
        const playSaving = savingPlays.includes(item.id);
        const listeningItem = { lessonId: id, itemId: item.id, readOnly: frozen };
        const listening = item.audio && settings.ready ? {
          ...settings,
          item: listeningItem,
          answered: !!latest,
          plays: Math.max(listeningPlays[item.id] ?? 0, lesson.listen_log[item.id] ?? 0),
          playSaving,
          onPlayed: async (slow: boolean) => {
            setSavingPlays(current => [...current, item.id]);
            try {
              const plays = await recordPlay(listeningItem, slow);
              if (plays !== null) setListeningPlays(previous => ({ ...previous, [item.id]: plays }));
            } finally {
              setSavingPlays(current => current.filter(id => id !== item.id));
            }
          },
          nextSrc: nextAudio?.src?.[settings.voice],
        } : undefined;
        return <div key={item.id}>
          {step && <p className={pencil}>{step.label}</p>}
          <LessonItem active={active} listening={listening} item={item} number={index} value={value} formatText={formatText}
          germanInput={/\b(?:deutsch|german)\b|tiếng đức/iu.test(subject)}
          disabled={playSaving || busy || !!session.verification || pending} readOnly={frozen}
          onChange={answer => { remember?.(positions[index]); session.change(item.id, answer); }} onReveal={level => void session.reveal(item.id, level)}
          onUploadState={uploading => setUploadingPhotos(photos => uploading ? [...photos, item.id] : photos.filter(id => id !== item.id))}
          feedbackResult={latest?.result} feedbackSupported={latest?.support === "solution"}
          feedbackPreview={latest?.feedback ? formatText(latest.feedback) :
            latest?.result ? words.result[latest.result as keyof typeof words.result] : current ?
              latest?.assessment_state ? assessmentMessage(latest.assessment_state, current.job_status) :
                awaiting ? words.status.grading : words.status.gradeLater : undefined}
          feedback={current ? onCodeLine => <>
            <Feedback submission={current} items={[item]} onCodeLine={onCodeLine} readOnly={frozen}
              formatText={formatText} onRefresh={() => void session.refreshFeedback()} />
            <PreviousFeedback entries={previous} item={item} readOnly={frozen} formatText={formatText} />
          </> : undefined} />
        </div>;
      }} />
  </Book>;
}

function sourceReadLabel(scope: string) {
  switch (scope) {
    case "full": return "Đã đọc toàn văn";
    case "partial": return "Đã đọc một phần";
    case "abstract": return "Chỉ đọc tóm tắt (abstract)";
    default: return scope ? `Nguồn · ${scope}` : "Nguồn";
  }
}

function LessonNotes({ lesson, formatText }: { lesson: Lesson; formatText: (text: string) => string }) {
  const blocks = [...(lesson.sheet ? sheetBlocks(lesson.sheet, formatText) : []), ...knowledgeBlocks(lesson.knowledge ?? [])];
  return <div className="mt-4 grid gap-3">
    {blocks.map(block => <div key={block.id}>{block.node}</div>)}
    {lesson.sections.map((section, index) => <section key={index}>
      <h2 className="font-hand text-xl">{section.heading}</h2>
      <p className="whitespace-pre-wrap break-words">{formatText(section.text)}</p>
    </section>)}
    {lesson.diagram && <pre className="overflow-x-auto whitespace-pre text-sm">{lesson.diagram}</pre>}
    {lesson.sources.map((source, index) => <p key={index} className="text-sm text-muted-paper">
      <a href={source.url} target="_blank" rel="noreferrer" className={pencilLink}>{source.title}</a>
      <span className="block">{lesson.notebookSources ? "Tài liệu của sổ · " : ""}{sourceReadLabel(source.readScope)} · {shortDay(source.retrievedAt)}</span>
    </p>)}
  </div>;
}

function PreviousFeedback({ entries, item, readOnly, formatText }: {
  entries: SubmissionView[];
  item: Lesson["items"][number];
  readOnly: boolean;
  formatText: (text: string) => string;
}) {
  if (!entries.length) return null;
  return <details>
    <summary className={pencilLink + " min-h-11 content-center cursor-pointer"}>Lần trước</summary>
    {entries.map(submission => <Feedback earlier key={submission.id} submission={submission} items={[item]}
      readOnly={readOnly} formatText={formatText} />)}
  </details>;
}
