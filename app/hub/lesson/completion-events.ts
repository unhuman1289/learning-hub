const storageKey = "lh-lesson-completion";
export const lessonCompletionEvent = "lh:lesson-completion";
type LessonChange = { learnerId: string; id: string; subjectId: string };

export function publishCompletion(learnerId: string, lesson: { id: string; subjectId: string }, broadcast: boolean) {
  const change = { learnerId, id: lesson.id, subjectId: lesson.subjectId };
  window.dispatchEvent(new CustomEvent("lh:lesson-changed", { detail: change }));
  if (broadcast) {
    try { localStorage.setItem(storageKey, JSON.stringify({ ...change, nonce: crypto.randomUUID() })); }
    catch { /* Other tabs can still refresh when focused. */ }
  }
}

export function relayCompletion(event: StorageEvent, learnerId: string) {
  if (event.key !== storageKey || !event.newValue) return;
  let change: LessonChange;
  try { change = JSON.parse(event.newValue); }
  catch { return; }
  if (change?.learnerId !== learnerId || typeof change.id !== "string" || typeof change.subjectId !== "string") return;
  window.dispatchEvent(new CustomEvent(lessonCompletionEvent, { detail: change }));
  window.dispatchEvent(new CustomEvent("lh:lesson-changed", { detail: change }));
}
