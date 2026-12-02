"use client";

import { lessons } from "../legacy-content";
import { getLessonDetail } from "../lesson-content";
import { Book } from "./notebook/book";
import { RuledPage, cx } from "../../components/notebook/paper";
import { LessonPage, type FoundationPage } from "./lesson-page";
import { coverTitle, trackInfo, type TrackId } from "./model";
import { PageLabel, RouteLink } from "./ui";
import type { NotebookTab, Route } from "./use-route";

/**
 * An old notebook address with no Hub 2 book to open (legacy-route.ts): the prepared foundation lessons of that
 * track, to read. Assigned v1 lessons and the shared workspace are retired.
 */
export function NotebookView({ track, tab, pageId, go }: {
  track: TrackId;
  tab: NotebookTab;
  pageId?: string;
  go: (route: Route) => void;
}) {
  const info = trackInfo(track);
  const foundation: FoundationPage[] = lessons
    .filter((lesson) => lesson.track === track)
    .map((lesson) => ({ id: lesson.id, track, title: lesson.title, lesson, detail: getLessonDetail(lesson.id) }));
  const current = foundation.find((page) => page.id === pageId) ?? foundation[0];

  return (
    <Book title={info.title} track={track} tab={tab} go={go}>
      <div className="relative rounded-[2px_6px_6px_6px] border border-line shadow-page">
        <CoverFlip key={track} title={coverTitle[track]} />
        {tab === "muc-luc" && <TableOfContents track={track} foundation={foundation} currentId={current?.id} go={go} />}
        <div className="min-w-0">
          {tab === "bai" && (
            current
              ? <LessonPage key={current.id} page={current} />
              : <RuledPage className="min-h-[60vh]"><p className="font-hand text-2xl leading-[3.5rem] relative top-2.5 text-accent">Sổ còn trống.</p></RuledPage>
          )}
          {tab === "muc-tieu" && <GoalsPage track={track} />}
        </div>
      </div>
    </Book>
  );
}

function CoverFlip({ title }: { title: string }) {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute left-0 right-0 top-0 z-20 h-[min(100%,80vh)] [perspective:2200px] motion-reduce:hidden">
      <div className="relative h-full w-full origin-left animate-cover-open [transform-style:preserve-3d]">
        {/* Outside: marble board, cloth spine, name label. */}
        <div className="absolute inset-0 overflow-hidden rounded-r-[6px] bg-marble shadow-cover [backface-visibility:hidden] [background-size:220px_220px]">
          <div className="absolute inset-y-0 left-0 w-8 border-r border-black/40 bg-spine" />
          <div className="absolute left-1/2 top-[12%] w-[min(70%,18rem)] -translate-x-1/2 rounded-2xl border-4 border-label bg-label px-6 py-5 text-center text-label-ink shadow-[inset_0_0_0_2px_var(--color-label-ink)]">
            <p className="font-hand text-3xl">{title}</p>
            <p className="mt-2 border-b-2 border-label-ink" />
            <p className="mt-5 border-b-2 border-label-ink" />
          </div>
        </div>
        {/* Inside of the cover, seen while it swings over. */}
        <div className="absolute inset-0 rounded-l-[6px] bg-paper-2 shadow-[inset_-20px_0_30px_-20px_rgb(0_0_0/0.35)] [backface-visibility:hidden] [transform:rotateY(180deg)]" />
      </div>
    </div>
  );
}

function TableOfContents({ track, foundation, currentId, go }: {
  track: TrackId;
  foundation: FoundationPage[];
  currentId?: string;
  go: (route: Route) => void;
}) {
  return (
    <RuledPage className="h-full min-h-[60vh] sm:pr-5">
      <h2 className="font-hand text-[28px] leading-[3.5rem] relative top-2.5">Mục lục</h2>
      <PageLabel>Bài nền</PageLabel>
      {foundation.length ? <ol>{foundation.map((page) => {
        const on = page.id === currentId;
        return (
          <li key={page.id} className="relative">
            <RouteLink
              route={{ view: "notebook", track, tab: "bai", page: page.id }}
              go={go}
              aria-current={on ? "page" : undefined}
              className={cx(
                "flex min-h-7 items-start justify-between gap-2 leading-7 transition-colors hover:text-accent-hover",
                on ? "font-semibold text-accent-hover" : "text-ink",
              )}
            >
              <span className="pencil-underline min-w-0">{page.title}</span>
            </RouteLink>
            {on && <span aria-hidden="true" className="absolute -left-3 top-2.5 h-2.5 w-2 bg-accent [clip-path:polygon(0_0,100%_50%,0_100%)] sm:-left-4" />}
          </li>
        );
      })}</ol> : <p className="leading-7 text-muted">Chưa có bài nền.</p>}
    </RuledPage>
  );
}

function GoalsPage({ track }: { track: TrackId }) {
  return (
    <RuledPage className="min-h-[60vh]">
      <h2 className="font-hand text-[28px] leading-[3.5rem] relative top-2.5 text-accent">Mục tiêu</h2>
      <p className="max-w-[68ch] font-print text-xl leading-7">{trackInfo(track).sub}</p>
      {track === "Deutsch" && (
        <p className="mt-7 max-w-[68ch] leading-7">A2 tự đánh giá → B2 trong một năm cho công việc và chứng chỉ → C2 dài hạn. Ưu tiên viết và nói; A2 cần đối chiếu bằng bài mẫu.</p>
      )}
    </RuledPage>
  );
}
