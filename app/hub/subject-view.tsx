"use client";

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { BookPage, Route } from "./use-route";
import type { ShelfApi } from "./use-shelf";
import { Book } from "./notebook/book";
import { rankedActions } from "./next-action";
import { NotebookRequests, NotebookToday } from "./notebook/today";
import { NotebookPath } from "./notebook/path";
import { NotebookHistory } from "./notebook/history";
import { useBook } from "./notebook/use-book";
import { pencilLink } from "./paper-bits";
import { RouteLink } from "./ui";
import { useFolioPanels } from "./notebook/use-folio-panels";
import { apiJson } from "./api";
import { SketchIcon } from "./sketch-icons";
import type { NotebookOverview } from "../../lib/learner-model/overview";
import type { NotebookReport } from "../../lib/notebook-report";

const Settings = lazy(() => import("./notebook/subject-settings").then(module => ({ default: module.SubjectSettings })));

export function SubjectView(props: { id: string; ownerId: string; drafts: Record<string, string>; page?: BookPage; shelf: ShelfApi; canEdit: boolean; canDelete?: boolean; canManage: boolean; returnTo?: Route; go: (route: Route) => void }) {
  return <SubjectBook key={JSON.stringify([props.ownerId, props.shelf.learner, props.id])} {...props} />;
}

function SubjectBook({ id, ownerId, drafts, page = "hom-nay", shelf, canEdit, canDelete = false, canManage, go, returnTo }: Parameters<typeof SubjectView>[0]) {
  const { data, error, refresh, plan, acceptPlan, acceptSubject, slow } = useBook(id, shelf.learner);
  const cachedSubject = error && shelf.offline ? shelf.subjects?.find(item => item.id === id) : undefined;
  const subject = data?.subject ?? cachedSubject;
  const editable = !shelf.learner || canEdit;
  const panels = useFolioPanels(JSON.stringify([ownerId, shelf.learner, id]), id);
  const historyOpen = panels.isOpen("history", page === "muc-luc");
  const workOpen = panels.isOpen("work", true);
  const closeSettings = useCallback(() => go({ view: "book", id, page: "hom-nay" }), [go, id]);
  const closePath = () => {
    closeSettings();
    requestAnimationFrame(() => document.getElementById("folio-path-link")?.focus({preventScroll:true}));
  };
  if (!subject) return error
    ? <p role="alert" className="mx-auto max-w-4xl">Chưa mở được sổ. <button className={pencilLink} onClick={() => void refresh()}>Thử lại</button></p>
    : <p role="status" className="mx-auto max-w-4xl text-muted">{shelf.error || "Đang mở sổ…"}</p>;
  const { book, requests } = data ?? {
    book: { lessons: [], nextOffset: null, adaptive: false, day: "", nightly: null, initial: null, setup: false, setupState: null, week: null },
    requests: [],
  };
  const items = data?.today ?? shelf.today?.items.filter(item => item.subjectId === id && !!item.lessonId) ?? [];
  const languagePlan = plan && "skills" in plan ? plan : null;
  const actions = rankedActions(items.filter(item=>!languagePlan?.unavailableIds.includes(item.id)), ownerId, shelf.learner, drafts);
  const practice = () => document.getElementById("notebook-today")?.scrollIntoView({ block: "start" });
  const language = !data?.goalWriter && subject.learningPurpose === "language";
  const canRequest = !!data && !shelf.offline && !shelf.learner && subject.status === "active" && !book.setup;
  const waitingForJourney = items.some(item=>item.journey?.status != null);
  const showPath = page === "tien-do";
  return <Book id={id} title={subject.title} page={page} go={go} returnTo={returnTo} paged compactNotebook>
    <article className="lh-notebook-page">
      <div className="lh-editorial-cover">
        <header className="lh-notebook-heading">
          <h1 className="lh-title">{subject.title}</h1>
          {subject.level && <p>{subject.level}</p>}
        </header>
        {!!book.week?.assigned && <p className="lh-book-glance">Tuần này · {book.week.completed}/{book.week.assigned} bài đã xong</p>}
        {data && <RouteLink route={{view:"book",id,page:"tien-do"}} go={go}
          id="folio-path-link" className="lh-text-button" aria-haspopup="dialog">Đường học</RouteLink>}
        {(error || shelf.offline) && <p role="status" className="text-sm">Chưa cập nhật được sổ. <button className={pencilLink} onClick={() => void refresh()}>Thử lại</button></p>}
      </div>
      <div className="lh-folio">
        <details className="lh-folio-parent" open={workOpen}>
          <summary className="lh-editorial-section" onClick={event => {event.preventDefault();panels.setOpen("work",!workOpen);}}>
            Bài học<SketchIcon name="chevron" size={17} /></summary>
          {workOpen && <>
            <NotebookToday subject={subject} book={book} actions={actions} language={language} showingReview={page === "tien-do"}
              learner={shelf.learner} go={go} refresh={refresh} onSnoozed={shelf.hideLesson} languagePlan={languagePlan} offline={!data || shelf.offline} />
            {canRequest && <div className="lh-folio-requests" aria-label="Xin bài và tự chọn">
              <NotebookRequests subject={subject} book={book} plan={plan} slow={slow} canRequestDaily={!!data?.canRequestDaily}
                dailyRequestBlocked={waitingForJourney || !!data?.dailyRequestBlocked} goalWriter={data?.goalWriter} onPlan={acceptPlan} requests={requests} go={go} refresh={refresh} />
            </div>}
          </>}
        </details>
        <details className="lh-folio-parent" open={historyOpen}>
          <summary className="lh-editorial-section" onClick={event => {event.preventDefault();panels.setOpen("history",!historyOpen);}}>
            Bài cũ<SketchIcon name="chevron" size={17} /></summary>
          {historyOpen && <div className="lh-folio-archive">
            {data ? <NotebookHistory subjectId={id} learner={shelf.learner} go={go} panels={panels} revision={data.archiveRevision} /> : <p>Cần kết nối để mở bài cũ.</p>}
          </div>}
        </details>
      </div>
    </article>
    {data && showPath && <FolioPath subjectId={id} learner={shelf.learner} canEdit={editable}
      onClose={closePath} onChange={refresh} onPractice={() => { closeSettings(); requestAnimationFrame(practice); }} />}
    {page === "cai-dat" && <Suspense fallback={<p role="status">Đang mở cài đặt…</p>}>
      <Settings subject={subject} shelf={shelf} canEdit={editable} canDelete={canDelete}
        listeningCompetency={data?.listeningCompetency}
        canManage={canManage} onSaved={acceptSubject} onRefresh={refresh} onClose={() => { void refresh(); closeSettings(); }} onDeleted={() => go({ view: "desk" })} />
    </Suspense>}
  </Book>;
}

function FolioPath({ subjectId, learner, canEdit, onClose, onChange, onPractice }: {
  subjectId: string; learner: string | null; canEdit: boolean; onClose: () => void;
  onChange: () => Promise<void>; onPractice: () => void;
}) {
  const [overview, setOverview] = useState<(NotebookOverview & { report: NotebookReport }) | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => { if (node?.open) node.close(); };
  },[]);
  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams({ view: "overview", ...(learner ? { learner } : {}) });
    void apiJson<NotebookOverview & { report: NotebookReport }>(`/api/subjects/${subjectId}?${params}`, { signal: request.signal })
      .then(value => { if (!request.signal.aborted) { setOverview(value); setError(false); } })
      .catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, [learner, retry, subjectId]);
  return <dialog ref={dialog} className="lh-folio-dialog" aria-labelledby="folio-path-title"
    onCancel={event => {event.preventDefault();onClose();}}>
    <header className="flex items-center justify-between gap-3">
      <h2 id="folio-path-title">Đường học</h2>
      <button className="lh-text-button" type="button" onClick={onClose}>Đóng</button>
    </header>
    {error && <p role="alert">Chưa tải được đường học. <button className={pencilLink} onClick={() => setRetry(n => n + 1)}>Thử lại</button></p>}
    {overview ? <NotebookPath data={overview} showProgress roadmap={overview.report.progress}
      subjectId={subjectId} learner={learner} canEdit={canEdit} onChange={onChange} onPractice={onPractice} />
      : !error && <p role="status">Đang tải đường học…</p>}
  </dialog>;
}
