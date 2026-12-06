"use client";

import { lazy, Suspense, useCallback, useState } from "react";
import { notebookLanguage, weekLabel } from "./notebook-glance";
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
    <header className="lh-hero lh-inner-hero">
      {!!(type || subject.level) && <p className="lh-kicker">{[type,subject.level].filter(Boolean).join(" · ")}</p>}
      <h1 className="lh-title">{subject.title}</h1>
      {language && subject.status === "active" && data.book && <p>{weekLabel(data.book.day)}</p>}
    </header>
    <div className="lh-spread">
      <div className="min-w-0">
        {data.book ? <NotebookToday subject={subject} book={data.book} actions={actions} language={language} showingReview={page === "tien-do"}
          learner={shelf.learner} go={go} refresh={data.refresh} onSnoozed={shelf.hideLesson} requests={data.requests} />
          : data.error ? <p role="alert">Chưa tải được bài học. <button className={pencilLink} onClick={() => void data.refresh()}>Thử lại</button></p>
          : <p role="status">Đang mở bài hôm nay…</p>}
      </div>
      <section className="lh-panel lh-sheet lh-plan">
        {data.overview ? <NotebookPath data={data.overview} showProgress={page === "tien-do"} roadmap={data.overview.report.progress}
          subjectId={id} learner={shelf.learner} canEdit={editable} onChange={data.refresh} onPractice={practice} />
          : data.error ? <p role="alert">Chưa đọc được đường học. <button className={pencilLink} onClick={() => void data.refresh()}>Thử lại</button></p>
          : <p role="status">Đang đọc đường học…</p>}
        <details open={historyOpen || page === "muc-luc"} className="mt-4 border-t border-rule pt-1"
          onToggle={event => {
            const open = event.currentTarget.open;
            setHistoryOpen(open);
            if (!open && page === "muc-luc") go({ view: "book", id });
          }}>
          <summary className="min-h-11 cursor-pointer content-center font-hand text-xl text-accent-paper">Lịch sử</summary>
          {(historyOpen || page === "muc-luc") && <NotebookHistory data={data} subjectId={id} learner={shelf.learner} go={go} />}
        </details>
        {(data.book?.speakingNotebook || subject.learningPurpose==="language") && !shelf.learner && <SpeakingHistory subjectId={id}/>}
      </section>
    </div>
    {page === "cai-dat" && <Suspense fallback={<p role="status">Đang mở cài đặt…</p>}>
      <Settings subject={subject} shelf={shelf} canEdit={editable} canDelete={canDelete}
        canManage={canManage} onClose={() => { void data.refresh(); closeSettings(); }} onDeleted={() => go({ view: "desk" })} />
    </Suspense>}
  </Book>;
}
