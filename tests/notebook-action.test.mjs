import test from "node:test";
import assert from "node:assert/strict";
import { sameNotebookAction, selectNotebookAction } from "../app/hub/notebook/next-action.ts";
import { notebookActions } from "../app/hub/notebook/action-adapter.ts";

const lesson = (id, patch = {}) => ({id, lessonId:id, subjectId:"book", title:id, category:"new", reason:"Bài mới", ...patch});
const row = (id, patch = {}) => ({id, completedAt:null, attempted:0, total:8, solutionsSeen:0, ...patch});
const select = (items, patch = {}) => selectNotebookAction({subjectId:"book", items, lessons:[], day:"2026-12-15", lookOnly:false, canRequest:false, ...patch});

test("notebook picks verification, draft, correction and partial work before fresh lessons", () => {
  const items = [lesson("new"), lesson("draft", {hasDraft:true}), lesson("fix", {category:"correction"}),
    lesson("submitted", {hasWork:true}), lesson("partial", {hasWork:true}), lesson("receipt")];
  const options = {lessons:[row("partial", {firstSubmittedAt:"t", attempted:4}), row("submitted", {firstSubmittedAt:"t", attempted:8})],
    localWork:new Map([["receipt","receipt"]])};
  const result = select(items, options);
  assert.equal(result.primary.label, "Kiểm tra lượt nộp");
  assert.deepEqual(result.others.map(action => [action.item.id, action.label]), [
    ["draft","Học tiếp"], ["fix","Sửa bài"], ["partial","Học tiếp"], ["new","Bắt đầu"], ["submitted","Xem bài đã nộp"],
  ]);
  assert.equal(select(items.filter(item => item.id === "submitted"), options).primary.label, "Xem bài đã nộp");
});

test("submitted journey waits behind available work, and speaking suspension keeps its look-only briefing secondary", () => {
  const waiting = lesson("scenario", {lessonId:null, journey:{status:"submitted"}, reason:"Đã nộp · đang chờ lời phê"});
  const suspended = lesson("disabled", {lessonId:null, speakingId:"call", speakingSuspended:true});
  const result = select([waiting, suspended, lesson("fresh")]);
  assert.equal(result.primary.item.id, "fresh");
  assert.equal(result.others[0].item.reason, waiting.reason);
  assert.equal(result.others[1].route.view, "speaking");
  assert.equal(select([suspended]).primary, undefined);
  assert.equal(select([waiting]).primary.route.view, "journey");
});

test("only the correct notebook, active assignments and available skills qualify", () => {
  const items = [lesson("foreign", {subjectId:"elsewhere"}), lesson("finished"), lesson("later"),
    lesson("unavailable"), lesson("current"), lesson("a"), lesson("b")];
  const options = {lessons:[row("finished", {completedAt:"t"}), row("later", {snoozedUntil:"2026-12-16"})],
    unavailableIds:["unavailable"], excludeLesson:"current", localWork:new Map([["later","draft"]])};
  const result = select(items, options);
  assert.equal(result.primary.item.id, "a");
  assert.deepEqual(result.others.map(action => action.item.id), ["b"]);
  assert.equal(sameNotebookAction(result.primary, select([lesson("b")]).primary), false);
  assert.equal(sameNotebookAction(result.primary, select([lesson("a")]).primary), true);
});

test("due skills, eligibility and look-only use their own labels and controls", () => {
  const due = lesson("due:book", {lessonId:null, category:"review", title:"Ôn lại 2 kỹ năng"});
  assert.equal(select([due]).primary.label, "Xem kỹ năng cần ôn");
  assert.equal(select([]).requestPrimary, false);
  assert.equal(select([], {canRequest:true}).requestPrimary, true);
  assert.equal(select([due], {canRequest:true}).requestPrimary, false);
  const otherLearner = select([lesson("fix", {category:"correction", hasDraft:true})], {
    lookOnly:true, canRequest:true, lessons:[row("fix")], localWork:new Map([["fix","receipt"]]),
  });
  assert.equal(otherLearner.primary.label, "Xem bài");
  assert.deepEqual(otherLearner.primary.route, {view:"lesson", id:"fix"});
  assert.equal(otherLearner.primary.snoozeId, undefined);
  assert.equal(select([], {canRequest:true, lookOnly:true}).requestPrimary, false);
});

test("book and summary adapters agree after excluding the lesson just completed and retain owner draft isolation", () => {
  const completed = lesson("current");
  const items = [completed, lesson("fresh"), lesson("local")];
  const book = {subject:{id:"book", status:"active"}, today:items,
    book:{day:"2026-12-15", lessons:[row("current", {completedAt:"t"})]}};
  const memory = {"v2:owner:local": JSON.stringify({answers:{i1:{answer:"Bản nháp thử"}}})};
  const fromBook = notebookActions(book, "owner", null, memory, null).primary;
  const fromSummary = notebookActions(book, "owner", null, memory, null, "current").primary;
  assert.equal(fromBook.item.id, "local");
  assert.equal(sameNotebookAction(fromBook, fromSummary), true);
  assert.equal(notebookActions(book, "owner", "learner", memory, null).primary.item.id, "fresh");
});
