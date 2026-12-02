"use client";

import { useState } from "react";
import { SketchIcon } from "./sketch-icons";
import { RuledPage, StickyNote } from "../../components/notebook/paper";
import type { LessonDetail, LessonSource } from "../lesson-content";
import type { StaticLesson, TrackId } from "./model";
import { buttonClass, PageLabel } from "./ui";

export type Drafts = { values: Record<string, string>; set: (key: string, value: string | undefined) => void };

/** One prepared foundation lesson of an old notebook; it is read, not answered. */
export type FoundationPage = { id: string; track: TrackId; title: string; lesson: StaticLesson; detail: LessonDetail | null };

type Body = {
  objective: string;
  prerequisites: string[];
  sections: { heading: string; text: string }[];
  diagram?: string;
  exercise: string;
  deliverable: string;
  questions: { question: string; rubric: string }[];
  sources: LessonSource[];
  nextTopic?: string;
  note?: string;
};

function staticSources(lesson: StaticLesson, detail: LessonDetail | null): LessonSource[] {
  if (detail?.sources.length) return detail.sources;
  return lesson.source ? [{
    title: lesson.sourceName,
    url: lesson.source,
    readScope: "Liên kết có trong bản xuất hiện tại; phạm vi đọc chưa được ghi nhận trong bài này.",
    retrievedAt: "",
    publishedAt: null,
  }] : [];
}

export function LessonPage({ page }: { page: FoundationPage }) {
  const { lesson, detail } = page;
  return (
    <LessonSheet
      key={lesson.id}
      meta={`Bài nền · ${lesson.level} · ${lesson.time} phút`}
      title={lesson.title}
      body={{
        objective: detail?.objective ?? lesson.body,
        prerequisites: detail?.prerequisites ?? [],
        sections: detail?.sections ?? [{ heading: "Ý chính", text: lesson.body }, { heading: "Ví dụ", text: lesson.example }],
        diagram: detail?.diagram,
        exercise: detail?.exercise ?? lesson.question,
        deliverable: detail?.deliverable ?? lesson.answer,
        questions: detail?.questions ?? [
          { question: lesson.question, rubric: lesson.answer },
          { question: "Nêu một giới hạn hoặc điều cần kiểm tra tiếp theo.", rubric: "Nêu một dữ kiện còn thiếu, nguồn cần mở hoặc giả định cần kiểm tra trước khi kết luận." },
        ],
        sources: staticSources(lesson, detail),
        nextTopic: detail?.nextTopic,
        note: detail?.note,
      }}
    />
  );
}

function LessonSheet({ meta, title, body }: { meta: string; title: string; body: Body }) {
  const [revealed, setRevealed] = useState<Record<number, boolean>>({});
  return (
    <div style={{ viewTransitionName: "lesson-page" }}>
    <RuledPage as="article" className="min-h-[70vh] pb-14 sm:pr-10">
      <div className="relative">
        <p className="text-xs font-semibold uppercase leading-7 tracking-[0.12em] text-muted">{meta}</p>
      </div>
      <h1 className="relative pt-7 font-print text-[1.375rem] font-medium leading-7 sm:top-2.5 sm:pt-0 sm:text-[2rem] sm:leading-[3.5rem]">{title}</h1>

      <PageLabel className="mt-7">Mục tiêu</PageLabel>
      <p className="max-w-[68ch] leading-7">{body.objective}</p>

      {body.prerequisites.length > 0 && (
        <>
          <PageLabel className="mt-7">Trước khi bắt đầu</PageLabel>
          <ul className="max-w-[68ch] list-['–__'] pl-4 leading-7">{body.prerequisites.map((item) => <li key={item}>{item}</li>)}</ul>
        </>
      )}

      <div className="max-w-[68ch]">
        {body.sections.map((section) => (
          <section key={section.heading} className="mt-7">
            <h2 className="font-print text-xl font-medium leading-7">{section.heading}</h2>
            <p className="whitespace-pre-wrap leading-7">{section.text}</p>
          </section>
        ))}
      </div>

      {body.diagram && (
        <StickyNote>
          <p className="font-hand text-lg text-accent-hover">Sơ đồ</p>
          <pre className="overflow-x-auto whitespace-pre font-mono text-[13px] leading-6">{body.diagram}</pre>
        </StickyNote>
      )}

      <section className="mt-14 max-w-[68ch]">
        <h2 className="font-hand text-[28px] leading-[3.5rem] relative top-2.5 text-accent">Bài tập</h2>
        <p className="whitespace-pre-wrap leading-7">{body.exercise}</p>
        <StickyNote tone="paper" className="rotate-[0.4deg]">
          <p className="font-hand text-lg text-accent-hover">Đầu ra cần có</p>
          <p>{body.deliverable}</p>
        </StickyNote>
      </section>

      <section className="max-w-[68ch]">
        <h2 className="font-hand text-[28px] leading-[3.5rem] relative top-2.5 text-accent">Tự kiểm tra</h2>
        <p className="text-sm leading-7 text-muted">Trả lời trong đầu hoặc vào bài làm trước, rồi mới mở đáp án gợi ý.</p>
        <ol className="mt-7 grid gap-7">
          {body.questions.map((item, index) => (
            <li key={`${index}-${item.question}`} className="relative">
              <span aria-hidden="true" className="absolute right-full top-0 mr-3 font-hand text-xl leading-7 text-accent sm:mr-4">{index + 1}.</span>
              <p className="leading-7">{item.question}</p>
              <button
                type="button"
                aria-expanded={!!revealed[index]}
                onClick={() => setRevealed((current) => ({ ...current, [index]: !current[index] }))}
                className={buttonClass("secondary")}
              >
                {revealed[index] ? "Ẩn đáp án gợi ý" : "Xem đáp án gợi ý"}
              </button>
              {revealed[index] && (
                <p className="border-l-2 border-accent pl-3 leading-7">
                  <span className="mr-2 font-hand text-lg text-accent">Gợi ý:</span>{item.rubric}
                </p>
              )}
            </li>
          ))}
        </ol>
      </section>

      {body.sources.length > 0 && (
        <section className="mt-14 max-w-[68ch]">
          <h2 className="flex items-center gap-2 font-hand text-[28px] leading-[3.5rem] relative top-2.5 text-accent"><SketchIcon name="clip" size={20} /> Kẹp tài liệu</h2>
          <ul className="grid gap-7">
            {body.sources.map((source) => (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noopener noreferrer" className="pencil-underline inline-flex items-center gap-1 font-semibold leading-7 text-accent">
                  {source.title} <SketchIcon name="external" size={15} />
                </a>
                <p className="text-[15px] leading-7">{source.readScope}</p>
                <p className="text-sm leading-7 text-muted">
                  {source.publishedAt ? `Xuất bản ${source.publishedAt} · ` : ""}
                  {source.retrievedAt ? `Đọc ngày ${new Date(source.retrievedAt).toLocaleDateString("vi-VN", { timeZone: "Europe/Berlin" })}` : "Chưa ghi ngày đọc"}
                </p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {body.nextTopic && (
        <p className="mt-14 flex max-w-[68ch] items-start gap-2 leading-7">
          <span className="shrink-0 font-hand text-lg text-accent">Bài sau</span>
          <SketchIcon name="forward" size={16} className="mt-1.5 shrink-0 text-accent" />
          <span>{body.nextTopic}</span>
        </p>
      )}
      {body.note && <p className="mt-7 max-w-[68ch] text-sm leading-7 text-muted">{body.note}</p>}
    </RuledPage>
    </div>
  );
}
