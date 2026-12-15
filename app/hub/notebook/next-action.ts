import type { TodayItem } from "../../../lib/today";
import type { NotebookLessonRow } from "../../../lib/lesson-v2/notebook-list";
import type { Route } from "../use-route";

export type NotebookAction = {
  item: TodayItem;
  route: Route;
  label: string;
  detail: string;
  priority: number;
  snoozeId?: string;
};

type LocalWork = "draft" | "receipt";
type SelectionInput = {
  subjectId: string;
  items: TodayItem[];
  lessons: NotebookLessonRow[];
  day: string;
  lookOnly: boolean;
  canRequest: boolean;
  unavailableIds?: readonly string[];
  localWork?: ReadonlyMap<string, LocalWork>;
  excludeLesson?: string;
};

export function eligibleNotebookItems({subjectId, items, lessons, day, unavailableIds = [], excludeLesson}: SelectionInput) {
  const hidden = new Set(unavailableIds);
  for (const row of lessons) {
    if (row.completedAt || row.snoozedUntil && row.snoozedUntil > day) hidden.add(row.id);
  }
  return items.filter(item => item.subjectId === subjectId && !hidden.has(item.id) &&
    (!item.lessonId || item.lessonId !== excludeLesson && !hidden.has(item.lessonId)));
}

/** Server order breaks ties. Use only explicit signals for drafts, submissions and feedback. */
export function selectNotebookAction(input: SelectionInput) {
  const rows = new Map(input.lessons.map(row => [row.id, row]));
  const actions = eligibleNotebookItems(input).map(item => {
    const row = item.lessonId ? rows.get(item.lessonId) : undefined;
    const action = describe(item, row, input.lookOnly, input.localWork?.get(item.id));
    return {item, ...action, ...(row && !input.lookOnly ? {snoozeId: row.id} : {})};
  }).sort((a, b) => a.priority - b.priority);
  const primary = actions.find(action => !action.item.speakingSuspended);
  return {primary, others: actions.filter(action => action !== primary), requestPrimary: !primary && !input.lookOnly && input.canRequest};
}

function describe(item: TodayItem, row: NotebookLessonRow | undefined, lookOnly: boolean, localWork?: LocalWork): Omit<NotebookAction, "item" | "snoozeId"> {
  const { journey, speakingId, lessonId, category, reason } = item;
  const route: Route = journey ? {view:"journey", id:item.id} : speakingId ? {view:"speaking", id:speakingId} : lessonId
    ? {view:"lesson", id:lessonId, ...(category === "correction" && !lookOnly ? {correction:true as const} : {})}
    : {view:"book", id:item.subjectId, page:"tien-do"};
  if (item.speakingSuspended) return {route, label:reason, detail:"", priority:8};
  if (!journey && !speakingId && !lessonId) return {route, label:"Xem kỹ năng cần ôn", detail:reason, priority:5};
  if (lookOnly) return {route, label:journey ? "Xem tình huống" : speakingId ? "Xem bài Nói" : "Xem bài", detail:reason, priority:4};
  if (journey) {
    if (journey.status === "submitted") return {route, label:"Xem tình huống", detail:reason, priority:6};
    const continuing = category === "correction" || item.hasDraft || item.hasWork;
    return {route, label:continuing ? "Tiếp tục tình huống" : "Mở tình huống",
      detail:journey.label || reason, priority:continuing ? 2 : 4};
  }
  if (localWork === "receipt") return {route, label:"Kiểm tra lượt nộp", detail:"Lượt nộp trên máy này chưa được xác nhận.", priority:0};
  if (item.hasDraft || localWork === "draft") return {route, label:"Học tiếp",
    detail:item.hasDraft ? "Có bản nháp đã lưu." : "Có bản nháp trên máy này.", priority:1};
  if (category === "correction") return {route, label:"Sửa bài", detail:reason, priority:2};
  if (row?.firstSubmittedAt) {
    const partial = row.attempted > 0 && row.attempted < row.total && row.solutionsSeen === 0;
    return {route, label:partial ? "Học tiếp" : "Xem bài đã nộp",
      detail:partial ? "Đã nộp một phần." : "Đã nộp bài.", priority:partial ? 3 : 6};
  }
  if (item.hasWork) return {route, label:"Xem bài", detail:reason, priority:6};
  return {route, label:speakingId ? "Mở bài Nói" : "Bắt đầu", detail:reason, priority:4};
}

export function sameNotebookAction(first: NotebookAction | undefined, next: NotebookAction | undefined) {
  return first?.item.id === next?.item.id && first?.label === next?.label && first?.item.title === next?.item.title &&
    JSON.stringify(first?.route) === JSON.stringify(next?.route);
}
