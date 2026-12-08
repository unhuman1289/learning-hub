import type { TodayItem } from "../../lib/today.ts";
import { hasLessonAnswer, parseStructuredAnswer } from "../../lib/lesson-v2/answer.ts";
import type { Route } from "./use-route.ts";
import { editorKeys, lessonDraftKey, readOfflineRecord } from "./lesson-v2/offline-draft.ts";

export function pendingSubmissionDraft(value: string | undefined) {
  const entry = parseObject(value);
  return typeof entry?.clientSubmissionId === "string" && !!entry.clientSubmissionId &&
    typeof entry.draftRevision === "number" && Number.isInteger(entry.draftRevision) && entry.draftRevision >= 0;
}

function parseObject(value: string | undefined) {
  try { return value ? JSON.parse(value) as Record<string, unknown> | null : null; }
  catch { return null; }
}

export type NextAction = { item: TodayItem; route: Route; label: string; localDraft?: boolean };

const rank = { correction: 1, review: 2, unfinished: 3, new: 4, exploration: 5 };

/** Today owns eligibility and tie order. A draft can promote only a lesson already in that list. */
export function nextActions(items: TodayItem[], owner: string, learner: string | null, memory: Record<string, string>) {
  const bySubject = new Map<string, NextAction>();
  for (const action of rankedActions(items,owner,learner,memory)) {
    if (!bySubject.has(action.item.subjectId)) bySubject.set(action.item.subjectId, action);
  }
  return bySubject;
}

export function rankedActions(items: TodayItem[], owner: string, learner: string | null, memory: Record<string, string>) {
  return items.map(item => {
    const key = !learner && item.lessonId ? lessonDraftKey(owner, item.lessonId) : null;
    const keys = key ? editorKeys(key) : [];
    const pending = keys.some(editor => {
      const record = readOfflineRecord(editor + ":submission");
      return record && !record.rejected && pendingSubmissionDraft(record.draft);
    });
    const drafts = keys.map(editor => memory[editor] ?? readOfflineRecord(editor)?.draft);
    // Code starters come from the lesson. Older local snapshots only store answers.
    const localWork = drafts.some(draft => {
      const answers = parseObject(draft)?.answers;
      return answers && typeof answers === "object" && Object.entries(answers).some(([itemId, entry]) => {
        const answer = typeof entry?.answer === "string" ? entry.answer : "";
        if (entry?.attachmentIds?.length) return true;
        const starter = item.codeStarters?.[itemId];
        if (typeof starter === "string") return hasLessonAnswer("code", answer, starter);
        if (!answer.trim() || answer.trim() === "{}") return false;
        const structured = parseStructuredAnswer(answer);
        return Array.isArray(structured) && structured.every(cell => typeof cell === "string")
          ? hasLessonAnswer("cloze", answer)
          : hasLessonAnswer("short", answer);
      });
    });
    const resume = !!(pending || localWork || item.hasDraft);
    const route: Route = item.journey ? {view:"journey",id:item.id} : item.speakingId ? {view:"speaking",id:item.speakingId} : item.lessonId
      ? { view: "lesson", id: item.lessonId, correction: item.category === "correction" ? true : undefined }
      : { view: "book", id: item.subjectId, page: "tien-do" };
    const label = item.journey ? item.journey.status && item.journey.status!=="submitted" ? "Học tiếp" : "Xem tình huống" : item.speakingSuspended ? item.reason : resume ? "Học tiếp" : item.category === "correction" ? "Sửa bài" : item.speakingId ? "Mở bài Nói" : !item.lessonId ? "Xem kỹ năng cần ôn" :
      item.hasWork ? "Học tiếp" : "Mở bài";
    return { item, route, label, localDraft: !item.hasDraft && !!(pending || localWork),
      priority: item.speakingSuspended ? 7 : resume ? 0 : !item.lessonId && !item.speakingId && !item.journey ? 6 : rank[item.category] };
  }).sort((a,b)=>a.priority-b.priority);
}
