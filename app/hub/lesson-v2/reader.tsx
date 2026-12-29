"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { feedbackForItems } from "../../../lib/feedback-history";
import { formatChemicalText, isChemistryNotebook } from "../../../lib/chemistry";
import { hasReaderAnswer } from "../../../lib/lesson-v2/answer";
import { waitingForFeedback, useLessonSession, type Lesson } from "../lesson/use-session";
import { LessonFlow } from "../lesson/flow";
import { lessonPositions, readLessonPosition, readLessonWorkPosition, saveLessonPosition } from "../lesson/position";
import { LessonItem } from "../lesson/item";
import { usePlaybackDeadline } from "../lesson/audio";
import { LessonHelp } from "../lesson/help";
import { ListeningBrowserNotice, useListeningSettings } from "../lesson/listening";
import { recordPlay, type ListeningAudio } from "../lesson/listen-api";
import { LessonSummary } from "../lesson/summary";
import { Book, lessonReturnRoute } from "../notebook/book";
import { SketchIcon } from "../sketch-icons";
import { PaperConfirm } from "../paper-confirm";
import { pencil, pencilLink, shortDay } from "../paper-bits";
import { buttonClass, RouteLink } from "../ui";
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
  id, ownerId, correction = false, learner, drafts, onLoaded, onClosed, onStudyAttempt, onCompleted, go, returnTo,
}: {
  id: string;
  ownerId: string;
  learner: string | null;
  drafts: Drafts;
  correction?: boolean;
  onLoaded?: (id: string, subject: string, study: StudyDay) => void;
  onClosed?: (id: string) => void;
  onStudyAttempt?: (key: string, subject: string|null) => void;
  returnTo?: Route;
  go: (route: Route) => void;
  onCompleted?: () => Promise<void>;
}) {
  performance.mark("f3:reader-render-start");
  const session = useLessonSession({ id, ownerId, learner, drafts, onLoaded, onClosed, onCompleted });
  const { lesson, answers, history, readonly, busy, pending, error, feedbackError, state } = session;
  // Remember even off-page and historical marks. Item layout effects run before this
  // passive effect, so only the first committed result can animate.
  const seenMarks = useRef(new Set<string>());
  useEffect(() => {
    for (const submission of history) for (const attempt of submission.attempts) {
      if (attempt.result || ("replayed" in submission && submission.replayed)) {
        seenMarks.current.add(JSON.stringify([ownerId, id, attempt.id]));
      }
    }
  }, [history, ownerId, id]);
  const [working,setWorking]=useState(false);
  const startWork=useCallback(()=>setWorking(true),[]);
  const workSubject=working && lesson && !readonly && !lesson.completedAt && !pending &&
    !session.verification && !session.checking && !session.workChoices.length && !session.offline
    ? lesson.subjectId : null;
  useEffect(()=>{
    const key="lesson:" + id;
    onStudyAttempt?.(key,workSubject);
    return ()=>onStudyAttempt?.(key,null);
  },[id,onStudyAttempt,workSubject]);
  const [repairing, setRepairing] = useState<string | null>(null);
  const itemCount = lesson?.items.length ?? 0;
  const questionPages = useMemo(() => Array.from({ length: itemCount }, (_, index) => [index + 1]), [itemCount]);
  const listening = lesson?.items.find(item => item.audio)?.audio;
  const hasListening = !!listening;
  const reviewEnded = usePlaybackDeadline(listening?.expiresAt);
  const settings = useListeningSettings(ownerId, hasListening && !readonly && !session.verification);
  const [listeningPlays, setListeningPlays] = useState<Record<string, number>>({});
  const [savingPlays, setSavingPlays] = useState<string[]>([]);
  const [uploadingPhotos, setUploadingPhotos] = useState<string[]>([]);
  if (session.verification === "failed") return <div className="mx-auto max-w-4xl px-3 py-2">
    <p role="alert" className="text-brick">{error}</p>
    <button className={pencilLink} onClick={session.retryReader}>Thử kết nối lại</button>
  </div>;
  if (!lesson || session.verification || session.checking) return <p role="status" className="mx-auto max-w-4xl p-6">Đang mở bài…</p>;
  if (session.workChoices.length) return <Book id={lesson.subjectId} title={lesson.subjectTitle || lesson.title} page="lesson" go={go} returnTo={returnTo} focusedLesson>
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
  const frozen = readonly || !!lesson.completedAt;
  const tutor = !frozen && !lesson.tutorLocked ? { lessonId: id, ownerId } : undefined;
  const answered = new Set(history.flatMap(submission => submission.attempts.map(attempt => attempt.item_id)));
  const eligible = lesson.items.filter(item => item.flag !== "item_void");
  const hasAnswer = (item: Lesson["items"][number]) => hasReaderAnswer(item, answers[item.id]);
  const answerCount = eligible.filter(item => hasReaderAnswer(item, answers[item.id], session.savedAnswers[item.id]?.attachmentIds ?? [])).length;
  const savedCount = eligible.filter(item => hasReaderAnswer(item, session.savedAnswers[item.id])).length;
  const unsubmitted = eligible.filter(item => {
    const previous = feedbackForItems(history, [item.id])[0]?.attempts[0];
    const answer = answers[item.id]?.answer ?? "";
    return (hasAnswer(item) || item.revealed.solutionSeen) && (!previous || previous.answer !== answer ||
      JSON.stringify(previous.attachmentIds ?? []) !== JSON.stringify(answers[item.id]?.attachmentIds ?? []));
  });
  const hasUnsubmittedWork = unsubmitted.length > 0;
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
  const blankCount = eligible.length - answerCount;
  const emptyReview = blankCount === eligible.length && !history.length && !pending;
  const showSubmit = !readonly && (pending || (!lesson.completedAt && (hasUnsubmittedWork || canRetryGrading)));
  const confirmFinish = session.confirmFinish && !busy && !pending;
  const correctionIndex = correction ? lesson.items.findIndex(item => {
    const result = feedbackForItems(history, [item.id])[0]?.attempts[0]?.result;
    return result === "incorrect" || result === "partial" || (!!item.witness && result === "ungradable");
  }) : -1;
  const positions = lessonPositions(lesson.items);
  const remember = (position: string, work?: { position: string; scrollY: number }) => saveLessonPosition(ownerId, learner, id, position, correction, work);
  const summaryIndex = lesson.items.length + 1;
  const fromJourney = returnTo?.view==="journey";
  const initialItem = () => {
    if (lesson.completedAt || pending) return { number: summaryIndex };
    const correctionOnly = correctionIndex >= 0 && !hasUnsubmittedWork;
    if (lesson.assignment && !correctionOnly && !history.length && Object.keys(lesson.draft).length) {
      const next = lesson.items.findIndex(item => !hasAnswer(item) && !item.revealed.solutionSeen);
      return next >= 0 ? { number: next + 1, resume: true } : { number: summaryIndex };
    }
    const restored = readLessonPosition(ownerId, learner, id, positions, correctionOnly);
    if (restored !== undefined) return { number: restored, resume: restored > 0 && restored < summaryIndex };
    if (correctionOnly) return { number: correctionIndex + 1, resume: true };
    const draftIndex = lesson.items.findIndex(item => unsubmitted.includes(item) && hasAnswer(item));
    if (draftIndex >= 0) return { number: draftIndex + 1, resume: true };
    if (answered.size || lesson.items.some(item => item.revealed.solutionSeen)) {
      const firstUnanswered = lesson.items.findIndex(item => !item.revealed.solutionSeen && !answered.has(item.id));
      return firstUnanswered >= 0 ? { number: firstUnanswered + 1, resume: true } : { number: summaryIndex };
    }
    return { number: lesson.template !== "reading" && !lesson.assignment && !fromJourney && session.hadPrefetch && lesson.items.length ? 1 : 0 };
  };
  const reviewClosed = !!lesson.completedAt && (reviewEnded || !!listening?.unavailable);
  const canFinish = !readonly && !reviewClosed && (lesson.completedAt || (history.length > 0 && !hasUnsubmittedWork && !session.waitingForGrade));
  const reflection = !learner && lesson.completedAt
    ? history.find(entry => entry.attempts.length > 0 && entry.attempts.every(attempt => attempt.result))
    : undefined;
  const hasMaterials = lesson.sheet || lesson.sections.length || lesson.diagram || lesson.knowledge?.length || lesson.sources.length;
  const materials = hasMaterials ? <LessonNotes lesson={lesson} formatText={formatText} />
    : <p>Bài này chưa có tài liệu kèm theo.</p>;
  const workError = error;
  const status = lesson.completedAt ? "Đã xong bài" :
    pending && !session.mayRetrySubmission ? busy ? "Đang kiểm tra lượt nộp…" : "Chưa xác nhận được lượt nộp" :
    pending ? "Chưa nhận lượt nộp" :
    state || (session.waitingForGrade ? "Đã nhận bài" : history.length ? "Đã nộp" : savedCount ? "Đã lưu nháp" : "");
  const back = lessonReturnRoute(lesson.subjectId, returnTo);
  const backLabel = back.view === "journey" ? "Về tình huống" : back.view === "desk" ? "Về bàn học" :
    back.view === "shelf" ? "Về tủ sách" : "Về sổ";
  const paperHeader = <header className="reader-paper-header">
    <div className="reader-paper-context">
      <RouteLink route={back} go={go} className="reader-return">
        <SketchIcon name="chevron" size={16} />{backLabel}
      </RouteLink>
      <strong>{subject}</strong>
    </div>
    {eligible.length > 0 && <div className="reader-progress" role="progressbar" aria-label="Tiến độ bài làm"
      aria-valuemin={0} aria-valuemax={eligible.length} aria-valuenow={answerCount}
      aria-valuetext={`Đã trả lời ${answerCount} trên ${eligible.length} câu`}>
      {answerCount > 0 && <span style={{ width: `${100 * answerCount / eligible.length}%` }} />}
    </div>}
    {status && <span role="status">{status === "Đã lưu" ? "Đã lưu nháp" : status}</span>}
  </header>;
  const comparison = session.conflict?.canResolve ? session.conflict : null;

  performance.mark("f3:reader-render-ready");
  return <Book id={lesson.subjectId} title={subject} page="lesson" go={go} returnTo={returnTo} readerLayout focusedLesson>
    {session.offline && <p role="status" className="mb-1 bg-[#f5ebd8] px-3 py-1 text-sm text-[#6e4a10]">Mất mạng</p>}
    {readonly && <p className="mb-1 font-hand text-lg text-oak-ink">Bạn đang xem bài của người học.</p>}
    {feedbackError && <p role="alert" className="mb-1 bg-paper px-3 py-2 text-ink-paper">
      {feedbackError} <button onClick={() => void session.refreshFeedback()} className={pencilLink}>{words.action.retry}</button>
    </p>}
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
    <LessonFlow initialItem={initialItem} initialWork={() => readLessonWorkPosition(ownerId, learner, id, positions)} positions={positions} onPosition={remember} onWorkStart={frozen ? undefined : startWork} groups={questionPages} deferGrouping={false} count={lesson.items.length} materials={materials} paperHeader={paperHeader}
      locked={busy || uploadingPhotos.length > 0 || savingPlays.length > 0} hint={session.pageEdgeHint} onHintSeen={session.pageEdgeHintSeen}
      workError={comparison ? "" : workError}
      help={current => {
        const item = lesson.items[current - 1];
        const unavailable = !item ? "Chọn một câu trong bài để hỏi Bột." :
          item.flag === "item_void" ? "Câu này đã được bỏ khỏi bài." :
          frozen ? "Bài đang ở chế độ xem." :
          item.helpLocked ? "Câu này cần tự làm trước khi xem gợi ý hoặc đáp án." :
          pending || busy ? "Đợi xác nhận thao tác đang thực hiện." : "";
        return <LessonHelp current={current} item={item} unavailable={unavailable} tutor={tutor}
          onReveal={session.reveal} formatText={formatText} />;
      }}
      page={(index, jump, active, activate) => {
        if (index === 0) return <>
          <h1 tabIndex={-1} data-lesson-heading className="font-print text-4xl leading-tight">{lesson.title}</h1>
          {lesson.assignment && <p className="mt-3">{lesson.assignment.situation}</p>}
          <p className="mt-3">{lesson.assignment?.objective ?? lesson.objective}</p>
          {(lesson.estMinutes || lesson.why) && <p className={pencil}>{[lesson.estMinutes ? `${lesson.estMinutes} phút` : "", lesson.why].filter(Boolean).join(" · ")}</p>}
        </>;
        if (index === summaryIndex) return <>
          <LessonSummary unsubmittedIds={unsubmitted.map(item => item.id)} uncertain={pending && !session.mayRetrySubmission && !busy} offlinePending={session.offline && pending} workError={comparison ? "" : workError} items={lesson.items} answers={answers} savedAnswers={session.savedAnswers} history={history} lessonId={id} subjectId={lesson.subjectId} ownerId={ownerId} drafts={drafts.values} learner={learner} waiting={session.waitingForGrade} pending={pending} readOnly={readonly} go={go} journeyRoute={returnTo?.view==="journey" ? returnTo : undefined}
            notebookOrigin={returnTo?.view==="book" && returnTo.id===lesson.subjectId ? returnTo : undefined}
            onQuestion={itemId => {
              const itemIndex = lesson.items.findIndex(item => item.id === itemId);
              if (itemIndex >= 0) jump(itemIndex + 1);
            }}
            progressKey={history.map(entry => entry.id + ":" + entry.job_status + ":" + entry.attempts.map(a => a.assessment_state + ":" + a.result + ":" + a.feedback).join("~")).join(",") + "|" + lesson.items.filter(item => item.revealed.solutionSeen).map(item => item.id).join(",")}
            completed={!!lesson.completedAt} justCompleted={session.justCompleted}
            submission={!frozen && emptyReview && blankCount > 0 ? <button type="button" className={buttonClass("primary", "reader-primary")}
              onClick={() => jump(lesson.items.indexOf(eligible[0]) + 1)}>Làm bài</button> :
              showSubmit && !session.conflict?.canResolve && session.conflict?.reason !== "lesson_completed" && <button type="button" className={buttonClass(confirmFinish || !!lesson.completedAt ? "secondary" : "primary", "reader-primary")} disabled={busy || session.revealing || (session.waitingForGrade && !pending) || savingPlays.length > 0}
                onClick={() => {
                  if (showRepair && !pending) { setRepairing(repairAttempt); jump(repairIndex + 1); }
                  else { setWorking(false); void session.submit(pending && !session.mayRetrySubmission); }
                }}>
                {pending ? busy ? "Đang kiểm tra lượt nộp…" : session.mayRetrySubmission ? "Thử nộp lại" : "Kiểm tra lượt nộp" :
                  showRepair ? "Sửa câu chưa đúng" : blankCount ? `Nộp bài · còn ${blankCount} câu trống` : "Nộp bài"} <span aria-hidden="true">→</span>
            </button>}
            finish={primary => canFinish && (!pending || !!lesson.completedAt) && <button type="button" className={buttonClass(lesson.completedAt ? "ghost" : primary && !confirmFinish ? "primary" : "secondary", "reader-primary")}
                disabled={busy || session.revealing || !!session.verification} onClick={() => {
                  if (!session.unanswered) setWorking(false);
                  void session.complete().then(done => { if (done === false) jump(0); });
                }}>
                {lesson.completedAt ? words.action.reopen : words.action.finish}
              </button>}>
            {(lesson.assignment?.output || lesson.output) && <p>{words.place.product} · {lesson.assignment?.output ?? lesson.output}</p>}
          </LessonSummary>
          <PaperConfirm open={confirmFinish}
            message={blankCount ? `Còn ${blankCount} câu chưa làm. Bạn vẫn muốn đánh dấu xong bài này?` : `Còn ${session.unanswered} câu chưa nộp. Bạn vẫn muốn đánh dấu xong bài này?`} confirmLabel={words.action.finish}
            onCancel={() => session.setConfirmFinish(false)} onConfirm={() => { setWorking(false); void session.complete(true); }} />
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
          {index === 1 && !lesson.assignment && !fromJourney && lesson.template !== "reading" &&
            !!lesson.objective && <p className="mb-3 text-sm text-muted-paper">{lesson.objective}</p>}
          {step && <p className={pencil}>{step.label}</p>}
          {!frozen && !latest && !pending && <p className="text-sm text-muted-paper">Chấm sau khi nộp</p>}
          <LessonItem active={active} listening={listening} item={item} number={index} value={value} formatText={formatText}
          ownerId={ownerId} savedPhotoIds={session.savedAnswers[item.id]?.attachmentIds}
          canRevise={!frozen && item.flag !== "item_void" && !pending && !session.waitingForGrade && !unsubmitted.includes(item) &&
            (latest?.result === "incorrect" || latest?.result === "partial")}
          germanInput={/\b(?:deutsch|german)\b|tiếng đức/iu.test(subject)}
          disabled={playSaving || busy || pending} readOnly={frozen}
          onChange={answer => { activate(); session.change(item.id, answer); }}
          onUploadState={uploading => setUploadingPhotos(photos => uploading ? [...photos, item.id] : photos.filter(id => id !== item.id))}
          mark={latest && !frozen && !pending && !session.offline && !feedbackError && !error &&
            !latest.dispute && !unsubmitted.includes(item) && !("replayed" in current && current.replayed)
            ? { key: JSON.stringify([ownerId, id, latest.id]), state: latest.assessment_state, seen: seenMarks }
            : undefined}
          feedbackResult={latest?.result} feedbackFromEarlier={!!latest && unsubmitted.includes(item)} feedbackSupported={latest?.support === "solution"}
          feedbackPreview={latest?.feedback ? formatText(shortFeedback(latest.feedback)) :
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

function shortFeedback(feedback: string) {
  if (feedback.length <= 180) return feedback;
  const end = feedback.lastIndexOf(" ", 177);
  const preview = feedback.slice(0, end > 90 ? end : 177).toWellFormed();
  return preview.replace(/\*\*/g, "") + "…";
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
