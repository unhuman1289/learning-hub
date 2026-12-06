"use client";

import { lazy, Suspense, useCallback, useState } from "react";
import { notebookLanguage } from "./notebook-glance";
import type { BookPage, Route } from "./use-route";
import type { ShelfApi } from "./use-shelf";
import { Book } from "./notebook/book";
import { rankedActions } from "./next-action";
import { NotebookToday } from "./notebook/today";
import { NotebookPath } from "./notebook/path";
import { NotebookHistory } from "./notebook/history";
import { useBook } from "./notebook/use-book";
import { pencilLink } from "./paper-bits";
import { SpeakingHistory } from "./notebook/speaking-history";

const Settings = lazy(() => import("./notebook/subject-settings").then(module => ({ default: module.SubjectSettings })));

export function SubjectView(props: { id: string; ownerId: string; drafts: Record<string, string>; page?: BookPage; shelf: ShelfApi; canEdit: boolean; canDelete?: boolean; canManage: boolean; returnTo?: Route; go: (route: Route) => void }) {
  return <SubjectBook key={JSON.stringify([props.ownerId, props.shelf.learner, props.id])} {...props} />;
}

function SubjectBook({ id, ownerId, drafts, page = "hom-nay", shelf, canEdit, canDelete = false, canManage, go, returnTo }: Parameters<typeof SubjectView>[0]) {
  const data = useBook(id, shelf.learner);
  const subject = data.subject;
  const editable = !shelf.learner || canEdit;
  const [historyOpen, setHistoryOpen] = useState(page === "muc-luc");
  const [planOpen, setPlanOpen] = useState(page === "tien-do");
  const closeSettings = useCallback(() => go({ view: "book", id, page: "hom-nay" }), [go, id]);
  if (!subject) return data.error
    ? <p role="alert" className="mx-auto max-w-4xl">Chưa mở được sổ. <button className={pencilLink} onClick={() => void data.refresh()}>Thử lại</button></p>
    : <p className="mx-auto max-w-4xl text-muted">{shelf.error || "Đang mở sổ…"}</p>;
  const today = data.today ?? [];
  const actions = rankedActions(today,ownerId,shelf.learner,drafts);
  const practice = () => document.getElementById("notebook-today")?.scrollIntoView({ block: "start" });
  const language = !!notebookLanguage(subject);
  const type = language ? "Sổ ngôn ngữ" : subject.learningPurpose === "knowledge" ? "Sổ kiến thức" : "";
  return <Book id={id} title={subject.title} page={page} go={go} returnTo={returnTo} paged compactNotebook>
    <article className="lh-notebook-page">
      <header className="lh-notebook-heading">
        <h1 className="lh-title">{subject.title}</h1>
        {!!(type || subject.level) && <p>{[type,subject.level].filter(Boolean).join(" · ")}</p>}
      </header>
      {data.book ? <NotebookToday subject={subject} book={data.book} actions={actions} language={language} showingReview={page === "tien-do"}
        learner={shelf.learner} go={go} refresh={data.refresh} onSnoozed={shelf.hideLesson} requests={data.requests} />
        : data.error ? <p role="alert">Chưa tải được bài học. <button className={pencilLink} onClick={() => void data.refresh()}>Thử lại</button></p>
        : <p role="status">Đang mở bài hôm nay…</p>}
      <section className="lh-panel lh-list lh-notebook-extras" aria-label="Thông tin sổ">
        <details open={planOpen || page === "tien-do"}
          onToggle={event => {
            const open = event.currentTarget.open;
            setPlanOpen(open);
            if (!open && page === "tien-do") go({ view: "book", id });
          }}>
          <summary className="lh-text-button">Đường học</summary>
          {(planOpen || page === "tien-do") && (data.overview
            ? <NotebookPath data={data.overview} showProgress={page === "tien-do"} roadmap={data.overview.report.progress}
                subjectId={id} learner={shelf.learner} canEdit={editable} onChange={data.refresh} onPractice={practice} />
            : data.error ? <p role="alert">Chưa tải được đường học. <button className={pencilLink} onClick={() => void data.refresh()}>Thử lại</button></p>
            : <p role="status">Đang tải đường học…</p>)}
        </details>
        <details open={historyOpen || page === "muc-luc"}
          onToggle={event => {
            const open = event.currentTarget.open;
            setHistoryOpen(open);
            if (!open && page === "muc-luc") go({ view: "book", id });
          }}>
          <summary className="lh-text-button">Lịch sử</summary>
          {(historyOpen || page === "muc-luc") && <>
            <NotebookHistory data={data} subjectId={id} learner={shelf.learner} go={go} />
            {(data.book?.speakingNotebook || subject.learningPurpose==="language") && !shelf.learner && <SpeakingHistory subjectId={id}/>}
          </>}
        </details>
      </section>
    </article>
    {page === "cai-dat" && <Suspense fallback={<p role="status">Đang mở cài đặt…</p>}>
      <Settings subject={subject} shelf={shelf} canEdit={editable} canDelete={canDelete}
        canManage={canManage} onClose={() => { void data.refresh(); closeSettings(); }} onDeleted={() => go({ view: "desk" })} />
    </Suspense>}
  </Book>;
}
