"use client";
import { renderEmphasis } from "../inline-emphasis";
import { Camera } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ItemView } from "../../../lib/lesson-v2/store";
import type { DraftAnswers } from "../../../lib/lesson-v2/actions";
import { RevealedSolution } from "../lesson-v2/hints";
import { pencil, pencilLink, ResultStamp } from "../paper-bits";
import { uploadPhoto } from "../lesson-v2/photo";
import { germanCharacters, hasVietnameseTyping } from "../lesson-v2/keyboard";
import { LessonAudio, type ListeningControls } from "./audio";
import { StructuredInput } from "../lesson-v2/inputs/structured";
import { RuledAnswerField } from "./ruled-answer-field";
import { readWitnessAnswer } from "../../../lib/lesson-v2/witness-answer";
export function LessonItem({
  active = true,
  item,
  listening,
  number,
  germanInput = false,
  feedback,
  feedbackPreview,
  mark,
  feedbackResult,
  feedbackSupported,
  feedbackFromEarlier,
  onUploadState,
  ownerId,
  savedPhotoIds,
  canRevise,
  value,
  disabled,
  readOnly,
  onChange,
  formatText = (text:string)=>text,
}: {
  active?: boolean;
  formatText?:(text:string)=>string;
  item: ItemView;
  listening?: ListeningControls;
  number: number;
  germanInput?: boolean;
  feedback?: (onCodeLine?: (line: number) => void) => ReactNode;
  feedbackPreview?: string;
  mark?: { key: string; state?: string; seen: RefObject<Set<string>> };
  feedbackResult?: string | null;
  feedbackSupported?: boolean;
  feedbackFromEarlier?: boolean;
  onUploadState: (uploading: boolean) => void;
  ownerId: string;
  savedPhotoIds?: string[];
  canRevise: boolean;
  value: DraftAnswers[string];
  disabled: boolean;
  readOnly: boolean;
  onChange: (answer: DraftAnswers[string]) => void;
}) {
  const [photoError, setPhotoError] = useState(""),
    [uploading, setUploading] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  const [focusLine, setFocusLine] = useState<{ line: number; key: number }>();
  const answerField = useRef<HTMLTextAreaElement>(null);
  const result = useRef<HTMLDivElement>(null);
  const lastResult = useRef(feedbackResult);
  useEffect(() => {
    if (!active) return;
    if (lastResult.current === feedbackResult) return;
    lastResult.current = feedbackResult;
    const editing = document.activeElement?.matches("input, textarea, select, [contenteditable]") &&
      result.current?.closest("[data-active]")?.contains(document.activeElement);
    if (!editing) result.current?.scrollIntoView({ block: "nearest" });
  }, [active, feedbackResult]);

  const { key: markKey, state: markState, seen } = mark ?? {};
  const waitingMark = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = waitingMark.current;
    waitingMark.current = null;
    if (!active || !markKey || !seen || document.hidden || !navigator.onLine || seen.current.has(markKey)) return;
    if (!feedbackResult && (markState === "grading" || markState === "handoff")) {
      waitingMark.current = markKey;
      return;
    }
    if (previous !== markKey || markState !== "ready" || !feedbackResult ||
      !["correct", "partial", "incorrect"].includes(feedbackResult) ||
      document.documentElement.hasAttribute("data-lesson-turn") || document.querySelector('[aria-modal="true"]')) return;
    const stamp = result.current?.firstElementChild;
    if (!stamp?.animate || !stamp.closest("[data-active]")) return;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    if (motion.matches) return;
    const rect = stamp.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!hit || !stamp.contains(hit)) return;
    const animation = stamp.animate([{ transform: "scale(1.08)", opacity: 0.45 }, {}],
      { duration: 220, easing: "ease-out" });
    const cancel = () => animation.cancel();
    motion.addEventListener("change", cancel);
    return () => {
      motion.removeEventListener("change", cancel);
      cancel();
    };
  }, [active, feedbackResult, markKey, markState, seen]);

  function jumpToLine(line: number) {
    setShowFeedback(false);
    setFocusLine(previous => ({ line, key: (previous?.key ?? 0) + 1 }));
  }
  let selected: string[] = [];
  try {
    const x = JSON.parse(value.answer || "[]");
    if (Array.isArray(x)) selected = x;
  } catch {}
  const fieldId = "answer-" + item.id;
  const correctionControl = useRef<HTMLElement>(null);
  const locked = readOnly || disabled || uploading;
  const [decision, evidence] = item.witness ? readWitnessAnswer(value.answer) ?? ["", value.answer] : ["", ""];
  const changeWitness = (conclusion: string, basis: string) =>
    onChange({...value, answer: conclusion || basis ? JSON.stringify([conclusion, basis]) : ""});
  return (
    <article className="lesson-item grid gap-3" ref={correctionControl}>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <h2 data-question-number={number} id={"question-" + item.id} tabIndex={-1}
          className="min-w-0 flex-[1_1_7em] scroll-mt-24 whitespace-pre-wrap break-words font-print text-[1.65rem] leading-tight">
          <span className="font-hand text-xl text-accent-paper">{number}.</span> {formatText(item.prompt)}
        </h2>
      </div>
      {item.instructions && <p className="text-muted-paper">{formatText(item.instructions)}</p>}
      {item.audio && (listening ? <LessonAudio audio={item.audio} {...listening} active={active} /> :
        <p role="status" className="text-sm text-muted-paper">Đang mở phần nghe…</p>)}
      {item.witness ? (
        <fieldset aria-labelledby={"question-" + item.id} disabled={locked} className="grid min-w-0 gap-3">
          <label className="grid gap-1">
            Kết luận
            <select className="min-h-11 w-full rounded border border-rule bg-transparent px-2 focus-visible:outline-2 focus-visible:outline-accent"
              value={decision} onChange={event => changeWitness(event.target.value, evidence)}>
              <option value="">Chọn kết luận</option>
              {item.witness.decisions.map(option => <option key={option}>{option}</option>)}
            </select>
          </label>
          <label className="grid gap-1">
            Căn cứ
            <span className={pencil} id={fieldId + "-format"}>{item.witness.evidence}</span>
            <input id={fieldId} aria-describedby={fieldId + "-format"} autoComplete="off"
              className="min-h-11 w-full border-b border-rule bg-transparent font-hand focus-visible:outline-2 focus-visible:outline-accent"
              value={evidence} onChange={event => changeWitness(decision, event.target.value)} />
          </label>
        </fieldset>
      ) : item.input === "choice" ? (
        <fieldset aria-labelledby={"question-" + item.id} className="min-w-0">
          <legend className="sr-only">Chọn đáp án</legend>
          {item.choices?.map((choice) => (
            // Marked the way one does in a notebook: a pen tick in a circle, the chosen line underlined.
            <label key={choice.id} className="flex min-h-11 cursor-pointer items-start gap-3 border-b border-rule py-2">
              <input
                type={item.singleChoice && selected.length <= 1 ? "radio" : "checkbox"}
                name={fieldId}
                className="peer sr-only"
                disabled={locked}
                checked={selected.includes(choice.id)}
                onChange={(e) =>
                  onChange({
                    ...value,
                    answer: JSON.stringify(e.target.type === "radio" ? [choice.id] : e.target.checked ? [...selected, choice.id] : selected.filter((x) => x !== choice.id)),
                  })
                }
              />
              <span aria-hidden="true" className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border-2 border-muted-paper font-hand text-lg leading-none text-transparent peer-checked:border-brick peer-checked:text-brick peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent-paper">✓</span>
              <span className="decoration-brick decoration-2 underline-offset-4 peer-checked:underline">{formatText(choice.text)}</span>
            </label>
          ))}
        </fieldset>
      ) : item.input === "short" || item.input === "long" ? (
        <div className="min-w-0">
          <label htmlFor={fieldId} className="sr-only">Bài làm của bạn</label>
          <RuledAnswerField id={fieldId} field={answerField} active={active} short={item.input === "short"}
            germanInput={germanInput} disabled={locked} value={value.answer}
            onChange={answer => onChange({ ...value, answer })} />
          {germanInput && !locked && <>
            <div role="group" aria-label="Ký tự tiếng Đức" className="flex flex-wrap gap-x-1">
              {germanCharacters.map(character => (
                <button key={character} type="button" aria-label={"Chèn " + character}
                  className={pencilLink + " inline-grid min-h-11 min-w-11 place-items-center text-lg"}
                  onPointerDown={event => event.preventDefault()}
                  onClick={() => {
                    const field = answerField.current;
                    if (!field) return;
                    const start = field.selectionStart ?? value.answer.length;
                    const end = field.selectionEnd ?? start;
                    const answer = value.answer.slice(0, start) + character + value.answer.slice(end);
                    if (answer.length > field.maxLength) return;
                    onChange({ ...value, answer });
                    field.focus();
                    requestAnimationFrame(() => field.setSelectionRange(start + 1, start + 1));
                  }}>{character}</button>
              ))}
            </div>
            {hasVietnameseTyping(value.answer) && <p role="status" className="text-sm text-muted">Có dấu tiếng Việt. Bạn thử đổi sang bàn phím tiếng Đức.</p>}
          </>}
        </div>
      ) : <StructuredInput item={item} value={value.answer} disabled={locked} focusLine={focusLine} active={active}
        onChange={answer => onChange({ ...value, answer })} />}
      {item.attachment !== "none" && (
        <div className="flex flex-wrap items-start gap-3 text-sm">
          <label className="relative inline-flex h-24 w-24 cursor-pointer flex-col items-center justify-center gap-1 rounded border border-dashed border-accent-paper bg-[#fffdf7] px-2 text-center font-hand text-base leading-none text-accent-paper focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-paper has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
            <Camera size={24} aria-hidden />
            <span>Đính kèm<br />ảnh bài làm</span>
          <input
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            aria-label="Đính kèm ảnh bài làm"
            id={"photo-" + item.id}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            disabled={locked || (value.attachmentIds?.length ?? 0) >= 4}
            onChange={async (e) => {
              const input = e.currentTarget;
              const file = input.files?.[0];
              if (!file) return;
              setUploading(true);
              onUploadState(true);
              setPhotoError("");
              try {
                const photo = await uploadPhoto(file, ownerId);
                onChange({ ...value, attachmentIds: [...(value.attachmentIds ?? []), photo.id] });
              } catch (error) {
                setPhotoError((error as Error).message);
              } finally {
                setUploading(false);
                onUploadState(false);
                input.value = "";
              }
            }}
          />
          </label>
          {uploading && <p role="status" className="grid h-24 w-24 place-items-center rounded border border-rule bg-[#f3efe6]">Đang tải ảnh…</p>}
          {photoError && <p role="alert">{photoError} Phần chữ vẫn ở ô bài làm.</p>}
          {value.attachmentIds?.map((photo, index) => (
            <figure key={photo} className="w-24">
              {/* Private, authenticated image; it must not pass through a public image optimizer. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={"/api/uploads/" + photo} alt="Ảnh bài làm đã gửi" className="h-24 w-24 -rotate-2 rounded border border-rule object-cover shadow-page" />
              <figcaption className="flex items-center justify-between gap-2">
                <a href={"/api/uploads/" + photo} target="_blank" rel="noreferrer" className={pencilLink + " inline-grid min-h-11 min-w-11 place-items-center"} aria-label={`Xem ảnh ${index + 1}`}>Xem</a>
                {!readOnly && <button type="button" className={pencilLink + " min-h-11 min-w-11"} aria-label={`Gỡ ảnh ${index + 1}`} disabled={disabled || uploading} onClick={() => {
                  const remaining = value.attachmentIds?.filter(id => id !== photo);
                  onChange({ ...value, attachmentIds: remaining?.length ? remaining : undefined });
                }}>Gỡ</button>}
              </figcaption>
              <p>{savedPhotoIds?.includes(photo) ? "Đã lưu ảnh" : "Ảnh chờ lưu vào nháp"}</p>
            </figure>
          ))}
        </div>
      )}
      {(item.input === "short" || item.input === "long") && value.answer && formatText(value.answer)!==value.answer && <p className={pencil}>Công thức: {formatText(value.answer)}</p>}
      {feedback && <div className="min-w-0 border-y border-rule py-2">
        {feedbackFromEarlier && <p className={pencil}>Lời phê lần nộp trước</p>}
        <div ref={result} role="status" className="scroll-mt-24 flex flex-wrap items-baseline gap-x-2 font-hand text-lg">
          {feedbackResult && <ResultStamp result={feedbackResult} className={feedbackSupported ? "opacity-60" : undefined} />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{feedbackSupported && feedbackResult === "correct"
            ? "Đã xem lời giải, không tính điểm."
            : renderEmphasis(feedbackPreview ?? "")}</span>
        </div>
        {!!feedbackResult && <RevealedSolution item={item} formatText={formatText} />}
        {canRevise && <button type="button" className={pencilLink + " min-h-11"} disabled={locked}
          onClick={() => correctionControl.current?.querySelector<HTMLElement>("textarea, input:not([type=file]), select")?.focus()}>
          Sửa câu chưa đúng
        </button>}
        {feedback && <details open={showFeedback} onToggle={event => setShowFeedback(event.currentTarget.open)}>
          <summary className={pencilLink + " min-h-11 content-center cursor-pointer"}>Chi tiết lời phê</summary>
          {showFeedback && feedback(item.input === "code" ? jumpToLine : undefined)}
        </details>}
      </div>}
    </article>
  );
}
