const maxAge = 24 * 60 * 60 * 1000;

function positionKey(owner: string, learner: string | null, lesson: string) {
  return "lh:lesson-position:" + JSON.stringify([owner, learner, lesson]);
}

export function lessonPositions(items: { id: string }[]) {
  return ["intro", ...items.map(item => "item:" + item.id), "summary"];
}

type WorkPosition = { position: string; scrollY: number };
type SavedPosition = { position: string; correction?: boolean; expiresAt: number; work?: WorkPosition };

function savedPosition(owner: string, learner: string | null, lesson: string): SavedPosition | undefined {
  try {
    const entry = JSON.parse(localStorage.getItem(positionKey(owner, learner, lesson)) ?? "null");
    if (entry && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now()) return entry;
  } catch { /* The reader can open with its usual starting page. */ }
}

export function readLessonPosition(owner: string, learner: string | null, lesson: string, positions: string[], correctionOnly = false) {
  const entry = savedPosition(owner, learner, lesson);
  if (!entry || (correctionOnly && entry.correction !== true)) return;
  const index = positions.indexOf(entry.position);
  if (index >= 0) return index;
}

export function readLessonWorkPosition(owner: string, learner: string | null, lesson: string, positions: string[]) {
  const entry = savedPosition(owner, learner, lesson);
  if (!entry) return;
  const work = entry.position === "summary" ? entry.work : { position: entry.position, scrollY: 0 };
  if (!work || !Number.isFinite(work.scrollY) || work.scrollY < 0) return;
  const number = positions.indexOf(work.position);
  if (number >= 0 && number < positions.length - 1) return { number, scrollY: work.scrollY };
}

export function saveLessonPosition(owner: string, learner: string | null, lesson: string, position: string, correction = false, work?: WorkPosition) {
  try {
    localStorage.setItem(positionKey(owner, learner, lesson), JSON.stringify({ position, correction, work, expiresAt: Date.now() + maxAge }));
  } catch { /* Page navigation works when browser storage is unavailable. */ }
}
