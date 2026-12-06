const maxAge = 24 * 60 * 60 * 1000;

function positionKey(owner: string, learner: string | null, lesson: string) {
  return "lh:lesson-position:" + JSON.stringify([owner, learner, lesson]);
}

export function lessonPositions(items: { id: string }[]) {
  return ["intro", ...items.map(item => "item:" + item.id), "summary"];
}

export function readLessonPosition(owner: string, learner: string | null, lesson: string, positions: string[], correctionOnly = false) {
  try {
    const entry = JSON.parse(localStorage.getItem(positionKey(owner, learner, lesson)) ?? "null");
    if (entry && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now() &&
      (!correctionOnly || entry.correction === true)) {
      const index = positions.indexOf(entry.position);
      if (index >= 0) return index;
    }
  } catch { /* The reader can open with its usual starting page. */ }
  return undefined;
}

export function saveLessonPosition(owner: string, learner: string | null, lesson: string, position: string, correction = false) {
  try {
    localStorage.setItem(positionKey(owner, learner, lesson), JSON.stringify({ position, correction, expiresAt: Date.now() + maxAge }));
  } catch { /* Page navigation works when browser storage is unavailable. */ }
}
