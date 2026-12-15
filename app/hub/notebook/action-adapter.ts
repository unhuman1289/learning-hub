import { rankedActions, pendingSubmissionDraft } from "../next-action.ts";
import { editorKeys, lessonDraftKey, readOfflineRecord } from "../lesson-v2/offline-draft.ts";
import { eligibleNotebookItems, selectNotebookAction } from "./next-action.ts";
import type { BookData, Plan } from "./use-book.ts";

export function notebookActions(data: BookData, owner: string, learner: string | null, drafts: Record<string, string>,
  plan: Plan | null, excludeLesson?: string, lookOnly = !!learner) {
  const input = {
    subjectId: data.subject.id,
    items: data.subject.status === "active" ? data.today : [],
    lessons: data.book.lessons,
    day: data.book.day,
    lookOnly,
    canRequest: data.subject.status === "active" && !data.book.setup && !data.book.sourceHold && data.canRequestDaily &&
      !data.dailyRequestBlocked && !data.today.some(item => item.journey?.status != null) && !plan,
    unavailableIds: plan && "skills" in plan ? plan.unavailableIds : undefined,
    excludeLesson,
  };
  const localWork = new Map<string, "draft" | "receipt">();
  if (!lookOnly && !learner) {
    const items = eligibleNotebookItems(input).filter(item => item.lessonId && !item.journey);
    // Reuse the desk's answer-aware draft detection. The selector keeps the server's original order.
    for (const {item, localDraft} of rankedActions(items, owner, null, drafts)) {
      const pending = editorKeys(lessonDraftKey(owner, item.lessonId!)).some(key => {
        const record = readOfflineRecord(key + ":submission");
        return record && !record.rejected && pendingSubmissionDraft(record.draft);
      });
      if (pending) localWork.set(item.id, "receipt");
      else if (localDraft) localWork.set(item.id, "draft");
    }
  }
  return selectNotebookAction({...input, localWork});
}
