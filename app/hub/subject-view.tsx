"use client";

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { BookPage, Route } from "./use-route";
import type { ShelfApi } from "./use-shelf";
import { Book } from "./notebook/book";
import { notebookActions } from "./notebook/action-adapter";
import { AdaptiveRequests } from "./notebook/request-icons";
import { NotebookRequests, NotebookToday } from "./notebook/today";
import { WeeklyAiReferencesPanel } from "./notebook/weekly-ai-references";
import { NotebookPlanRequest } from "./notebook/skill-plan-request";
import { NotebookPath } from "./notebook/path";
import { NotebookHistory } from "./notebook/history";
import { useBook } from "./notebook/use-book";
import { sameNotebookAction, type NotebookAction } from "./notebook/next-action";
import { pencilLink } from "./paper-bits";
import { RouteLink } from "./ui";
import { useFolioPanels } from "./notebook/use-folio-panels";
import { apiJson } from "./api";
import { SketchIcon } from "./sketch-icons";
import type { NotebookOverview } from "../../lib/learner-model/overview";
import { prefetchLesson } from "./lesson/prefetch";
import type { NotebookReport } from "../../lib/notebook-report";

const FractionReview = lazy(() => import("./notebook/fraction-review").then(module => ({ default: module.FractionReview })));
const ProfileSettings = lazy(() => import("./notebook/subject-settings").then(module => ({ default: module.NotebookProfileSettings })));
const LearningPermissions = lazy(() => import("./notebook/subject-settings").then(module => ({ default: module.NotebookLearningPermissions })));

export function SubjectView(props: { id: string; ownerId: string; drafts: Record<string, string>; page?: BookPage; shelf: ShelfApi; canUseMemory: boolean; returnTo?: Route; go: (route: Route) => void }) {
  const { ownerId, id, shelf: { learner } } = props;
  return <SubjectBook key={JSON.stringify([ownerId, learner, id])} {...props} />;
}

function SubjectBook({ id, ownerId, drafts, page = "hom-nay", shelf, canUseMemory, go, returnTo }: Parameters<typeof SubjectView>[0]) {
  const { data, error, refresh, plan, acceptPlan, acceptSubject, slow } = useBook(id, shelf.learner, ownerId);
  const subject = data?.subject;
  const panels = useFolioPanels(JSON.stringify([ownerId, shelf.learner, id]), id);
  const historyOpen = panels.isOpen("history", page === "muc-luc");
  const [opening, setOpening] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const memoryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const close = () => setMemoryOpen(false);
    window.addEventListener("pagehide", close);
    return () => window.removeEventListener("pagehide", close);
  }, []);
  const closeMemory = () => {
    setMemoryOpen(false);
    requestAnimationFrame(() => memoryButton.current?.focus());
  };
  const [openError, setOpenError] = useState("");
  const selection = data ? notebookActions(data, ownerId, shelf.learner, drafts, plan) : undefined;
  const showPath = page === "tien-do" || page === "cai-dat";
  const nextLesson = !error && !shelf.learner && !showPath && selection?.primary?.route?.view === "lesson"
    ? selection.primary.route.id : undefined;
  const refreshBook = useCallback(async () => { await refresh(); }, [refresh]);
  const accessAlert = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error === "access") accessAlert.current?.focus();
  }, [error]);
  const previousPage = useRef(page);
  useEffect(() => {
    if (previousPage.current !== page) setMemoryOpen(false);
    if (previousPage.current === "cai-dat" && page !== "cai-dat") {
      requestAnimationFrame(() => memoryButton.current?.focus({preventScroll:true}));
    }
    previousPage.current = page;
  }, [page]);
  const closeSettings = () => {
    go({ view: "book", id, page: "tien-do" });
  };
  async function openAction(route: Route, chosen: NotebookAction) {
    if (opening) return;
    if (route.view === "book") { go(route); return; }
    const from = location.href;
    setOpenError("");
    setOpening(true);
    try {
      const confirmed = await refresh();
      if (!confirmed || location.href !== from) return;
      const next = notebookActions(confirmed, ownerId, shelf.learner, drafts,
        confirmed.assignmentPlan ?? confirmed.languagePlan ?? confirmed.book.nightly);
      const matching = chosen === selection?.primary ? next.primary :
        next.others.find(action => action.item.id === chosen.item.id) ?? next.primary;
      if (sameNotebookAction(chosen, matching)) go(route);
      else setOpenError("Danh sách bài đã thay đổi. Hãy chọn lại.");
    } finally {
      setOpening(false);
    }
  }
  useEffect(() => {
    if (nextLesson) return prefetchLesson(ownerId, null, nextLesson);
  }, [nextLesson, ownerId]);
  if (!subject) return error
    ? <p ref={accessAlert} tabIndex={-1} role="alert" className="mx-auto max-w-4xl">
        {error === "access" ? "Hồ sơ hoặc quyền xem đã thay đổi." : "Chưa mở được sổ."}{" "}
        <button className={pencilLink} onClick={() => void refresh()}>Thử lại</button>
      </p>
    : <p role="status" className="mx-auto max-w-4xl text-muted">{shelf.error || "Đang mở sổ…"}</p>;
  // The confirmed book authorizes self, guardian and admin, who share the notebook permissions.
  const { book, requests } = data ?? {
    book: { lessons: [], nextOffset: null, adaptive: false, day: "", nightly: null, initial: null, setup: false, setupState: null, week: null },
    requests: [],
  };
  const language = !data?.goalWriter && subject.learningPurpose === "language";
  const canRequest = !!data && !shelf.learner && subject.status === "active" && !book.setup;
  const waitingForJourney = data?.today.some(item => item.journey?.status != null);
  const dailyBlocked = !!waitingForJourney || !!data?.dailyRequestBlocked;
  const sharedRequest = language || !!data?.canRequestDaily || dailyBlocked;
  const combine = canRequest && book.adaptive && sharedRequest && !plan && !dailyBlocked && !book.sourceHold;
  const dailyButton = <NotebookPlanRequest subjectId={id} plan={plan} language={language} slow={slow}
    blocked={dailyBlocked || !!book.sourceHold} primary={!!selection?.requestPrimary} onSaved={acceptPlan} />;
  const daily = canRequest && sharedRequest && (!book.sourceHold || plan)
    ? <div className="lh-folio-daily" aria-label="Bài chính">
        {combine ? <div className="lh-folio-requests">
          <AdaptiveRequests ownerId={ownerId} initial={requests} subjectId={id} sourceScope={subject.sourceScope}
            speakingAvailable={book.speakingAvailable} blank={dailyButton} primary={!!selection?.requestPrimary} go={go} onSaved={refreshBook} />
        </div> : dailyButton}
      </div>
    : undefined;
  const changeTab = (next: Route) => {
    setOpenError("");
    go(next);
  };
  const practice = () => go({view:"book", id, page:"hom-nay"});
  return <Book id={id} title={subject.title} page={page} go={go} returnTo={returnTo} day={book.day} paged compactNotebook>
    <article className="lh-notebook-page">
      <div className="lh-editorial-cover">
        <header className="lh-notebook-heading">
          <h1 className="lh-title">{subject.title}</h1>
          {subject.level && <p>{subject.level}</p>}
        </header>
        {!!book.week?.assigned && <p className="lh-book-glance">Tuần này · {book.week.completed}/{book.week.assigned} bài đã xong</p>}
        <nav className="lh-folio-nav" aria-label="Trang trong sổ">
          <RouteLink route={{view:"book", id, page:"hom-nay"}} go={changeTab} className="lh-text-button"
            aria-current={!showPath ? "page" : undefined}>Bài học{!showPath && <SketchIcon name="forward" size={16} />}</RouteLink>
          <RouteLink route={{view:"book", id, page:"tien-do"}} go={changeTab} className="lh-text-button"
            aria-current={showPath ? "page" : undefined}>Giáo án{showPath && <SketchIcon name="forward" size={16} />}</RouteLink>
        </nav>
      </div>
      <div className="lh-folio">
        <i className="lh-folio-ribbon" aria-hidden="true" />
        <button ref={memoryButton} type="button" className="lh-folio-ribbon-button" aria-label="Hồ sơ học"
          aria-haspopup="dialog" aria-expanded={memoryOpen || page === "cai-dat"} onClick={() => setMemoryOpen(true)} />
        {showPath ? <>
          <div className="lh-folio-profile-space" aria-hidden="true" />
          <FolioPath subjectId={id} learner={shelf.learner} onChange={refreshBook} onPractice={practice} />
          {!shelf.learner && (book.transferReview || subject.learnProfile) && <Suspense>
            <LearningPermissions subject={subject} viewer={ownerId} transferReview={book.transferReview} onRefresh={refreshBook} />
          </Suspense>}
        </> : <>
          <NotebookToday subject={subject} book={book} selection={selection} learner={shelf.learner} go={go}
            refresh={refreshBook} daily={daily} plan={plan} panels={panels} opening={opening} openError={openError} openAction={openAction} />
          {!shelf.learner && book.localFractionReview && <Suspense>
            <FractionReview key={book.localFractionReview.id} exercise={book.localFractionReview} />
          </Suspense>}
          {subject.status === "active" && subject.systemKind !== "explore" && <details className="lh-folio-parent">
            <summary className="lh-editorial-section">
              Nguồn học hằng tuần<SketchIcon name="chevron" size={17} />
            </summary>
            <div className="lh-folio-archive">
              <p>Các sổ đang học được xét tự động mỗi tuần. Chỉ sổ đã cho phép nguồn bổ sung mới được xét tra cứu, và chỉ khi hơn một nửa
                số nguồn hiện tại, tính mỗi nguồn một lần, đã được dùng trong bài tập có bằng chứng đạt yêu cầu.
                Tra cứu chỉ lấy thông tin công khai từ nhà cung cấp được cấp quyền cho chủ đề đó, không gửi dữ liệu học tập.</p>
              <p>Nguồn mới cần được duyệt quyền sử dụng. Mỗi lần thay, một nguồn mới vào và một nguồn cũ ra.
                Trích dẫn trong bài đã lưu vẫn được giữ.</p>
              <p>Sổ dùng nguồn riêng, sổ nhạy cảm và hồ sơ đã tắt nguồn công khai đều được giữ nguyên.
                Sổ cũng giữ nguyên nguồn khi chủ đề chưa có nguồn phù hợp được duyệt.
                Người quản lý có thể tắt nguồn công khai cho từng hồ sơ.</p>
            </div>
          </details>}
          {!shelf.learner && book.weeklyAiReferences?.optedIn &&
            <WeeklyAiReferencesPanel state={book.weeklyAiReferences} subjectId={id} viewerId={ownerId} refresh={refreshBook} />}
          <details className="lh-folio-parent" open={historyOpen}>
            <summary className="lh-editorial-section" onClick={event => {event.preventDefault();panels.setOpen("history",!historyOpen);}}>
              Bài cũ<SketchIcon name="chevron" size={17} /></summary>
            {historyOpen && data && <div className="lh-folio-archive">
              <NotebookHistory subjectId={id} learner={shelf.learner} go={go} panels={panels} revision={data.archiveRevision} />
            </div>}
          </details>
          {canRequest && <NotebookRequests combined={combine} ownerId={ownerId} subject={subject} book={book} sharedRequest={sharedRequest}
            goalWriter={data.goalWriter} requests={requests} go={go} refresh={refreshBook} panels={panels} />}
        </>}
      </div>
    </article>
    {(page === "cai-dat" || memoryOpen) &&
      <Suspense fallback={<p role="status">Đang mở Hồ sơ học…</p>}>
        <ProfileSettings subject={subject} shelf={shelf} viewer={ownerId}
          saveProfile={shelf.learner || subject.status==="archived" ? undefined : async (revision,goal) => {
            const saved=await shelf.update(id,{revision,goal});
            acceptSubject(saved);
            return saved;
          }}
          refreshProfile={async () => (await refresh())?.subject}
          showWeekly={canUseMemory && !shelf.learner && subject.status !== "archived"} onClose={page === "cai-dat" ? closeSettings : closeMemory}
          canDelete={!shelf.learner && subject.status !== "archived"} onDeleted={() => go({view:"desk"})} />
      </Suspense>}
  </Book>;
}

function FolioPath({ subjectId, learner, onChange, onPractice }: {
  subjectId: string; learner: string | null;
  onChange: () => Promise<void>; onPractice: () => void;
}) {
  const [overview, setOverview] = useState<(NotebookOverview & { report: NotebookReport }) | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({ view: "overview", ...(learner ? { learner } : {}) });
    void apiJson<NotebookOverview & { report: NotebookReport }>(`/api/subjects/${subjectId}?${params}`, { signal: request.signal })
      .then(value => { if (!request.signal.aborted) { setOverview(value); setError(false); } })
      .catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, [learner, retry, subjectId]);
  return <section aria-label="Giáo án">
    {error && <p role="alert">Chưa tải được giáo án. <button className={pencilLink} onClick={() => setRetry(n => n + 1)}>Thử lại</button></p>}
    {overview ? <NotebookPath data={overview} roadmap={overview.report.progress}
      subjectId={subjectId} learner={learner} canEdit onChange={onChange} onPractice={onPractice} />
      : !error && <p role="status">Đang tải giáo án…</p>}
  </section>;
}
