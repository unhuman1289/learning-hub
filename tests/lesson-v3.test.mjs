import { authoredLessonPackageV3 } from '../lib/contracts/lesson-package-v3.ts';
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lessonPackageV3 } from "../lib/contracts/lesson-package-v3.ts";
import { memoryDb } from "./d1-adapter.mjs";
import { DEFAULT_LIMITS } from "../lib/subjects/sql.ts";
import { queueSubmission } from './legacy-assessment-job.mjs';
import { leaseJobs, readJob } from "../lib/ai-jobs/lease.ts";
import { saveDraft } from "../lib/lesson-v2/actions.ts";
import { insertLessonV2, readLessonV2 } from "../lib/lesson-v2/store.ts";
import { validateLessonPackage } from "../lib/lesson-v2/validate.ts";
import { submitLesson, readSubmission, parseSubmission } from "../lib/evidence/submit.ts";
import { autoGradeStructured } from "../lib/evidence/autograde.ts";

const original = JSON.parse(readFileSync(new URL("../fixtures/contracts/lesson-v2/deutsch-modalverb.json", import.meta.url)));
const base = Object.fromEntries(Object.entries(original.items[0]).filter(([field]) =>
  !["input", "choices", "key", "rubric"].includes(field)));
const text = value => ({ type: "text", accepted: [value], caseSensitive: false });
const option = id => ({ id, text: id });
const fixtures = [
  [{ input:"cloze", fragments:["", " und ", ""], key:{ type:"cloze", blanks:[text("Ja"),text("Nein")] } }, ["  ja ", "NEIN"], ["ja", ""]],
  [{ input:"match", left:[option("a"),option("b")], right:[option("c"),option("d")], key:{type:"match",pairs:[["a","c"],["b","d"]]} }, { a:"c",b:"d" }, { a:"c" }],
  [{ input:"order", steps:[option("a"),option("b"),option("c")], key:{type:"order",sequence:["a","c","b"]} }, ["a","c","b"], ["a","b","c"]],
  [{ input:"label", image:"animal-cell", description:"Hai điểm trên hình", marks:[{x:20,y:30},{x:70,y:40}], key:{type:"label",labels:[text("Nhân"),text("Màng")]} }, ["nhân","màng"], ["nhân",""]],
  [{ input:"table", headers:["A","B"], rowLabels:["1"], key:{type:"table",cells:[text("Đúng"),{type:"numeric",value:"2",tolerance:0.2,unit:null}]} }, ["đúng","2.1"], ["đúng","3"]],
];

function lesson(item, knowledge = []) {
  return { ...original, contract:"lesson-package/3", items:[{ ...base, ...item }], knowledge };
}

for (const [item, right, partial] of fixtures) {
  test(`validates and scores ${item.input} with partial credit`, () => {
    const parsed = lessonPackageV3.parse(lesson(item));
    const key = parsed.items[0].key;
    assert.equal(autoGradeStructured(key, JSON.stringify(right)).score, 1);
    const some = autoGradeStructured(key, JSON.stringify(partial));
    assert.equal(some.result, "partial");
    assert.ok(some.score > 0 && some.score < 1);
    assert.equal(autoGradeStructured(key, "not JSON").score, 0);
  });
}

test("ordering accepts each declared permutation and rejects alternatives with missing steps", () => {
  const item = fixtures[2][0];
  const key = { ...item.key, sequences: [["b", "a", "c"]] };
  const parsed = lessonPackageV3.parse(lesson({ ...item, key }));
  assert.equal(autoGradeStructured(parsed.items[0].key, '["b","a","c"]').result, "correct");
  assert.equal(autoGradeStructured(parsed.items[0].key, '["a","c","b"]').result, "correct");
  assert.equal(lessonPackageV3.safeParse(lesson({
    ...item, key: { ...key, sequences: [["b", "a"]] },
  })).success, false);
});

test("code requires a rubric, and figures accept bounded data only", () => {
  const code = { input:"code", language:"rust", starter:"fn main() {}", lines:6,
    rubric:[{criterion:"Đúng yêu cầu",points:1},{criterion:"Tên rõ ràng",points:1}] };
  const figure = { kind:"figure", figure:{type:"flow",description:"Hai bước",steps:[option("a"),option("b")],edges:[["a","b"]]} };
  assert.ok(lessonPackageV3.safeParse(lesson(code,[figure])).success);
  assert.equal(lessonPackageV3.safeParse(lesson({...code,rubric:[]})).success,false);
  assert.equal(lessonPackageV3.safeParse(lesson(code,[{...figure,figure:{...figure.figure,svg:"<svg/>"}}])).success,false);
  assert.equal(lessonPackageV3.safeParse(lesson(code,[{...figure,figure:{...figure.figure,edges:[["a","c"]]}}])).success,false);
  assert.equal(lessonPackageV3.safeParse(lesson({...fixtures[0][0],fragments:["",""]})).success,false);
});

test("D1 round-trip preserves all v3 drafts and reads, submits and leases stored v3 after changing item kinds", async () => {
  const db = memoryDb();
  try {
    const subjectId = "sub_99999999999999999999";
    const learnerId = "learner-v3";
    const now = new Date("2026-11-12T12:00:00Z");
    const stamp = now.toISOString();
    db.sqlite.prepare("INSERT INTO user(id,name,email,email_verified,created_at,updated_at,role,status) VALUES(?,?,?,1,1,1,'learner','active')")
      .run(learnerId, "Học thử", "learner-v3@example.test");
    db.sqlite.prepare("INSERT INTO subjects(id,learner_id,title,template,status,limits,created_by,created_at,updated_at) VALUES(?,?,?,'skill','active',?,?,?,?)")
      .run(subjectId, learnerId, "Sinh học thử", JSON.stringify({ ...DEFAULT_LIMITS, itemKinds: ['label', 'table'] }), learnerId, stamp, stamp);
    const inputs = [
      ...fixtures,
      [{ input: "code", language: "rust", starter: "fn count() {}", lines: 6,
        rubric: [{ criterion: "Đếm đúng", points: 1 }, { criterion: "Kiểu trả về", points: 1 }] }, "fn count() -> usize { 2 }"],
    ];
    const exercise = {
      ...original, contract: "lesson-package/3",
      items: inputs.map(([item], i) => ({ ...base, ...item, id: "i" + (i + 1), prompt: "Câu thử " + i })),
      stages: [{ stage: "independent", title: "Tự làm", itemIds: inputs.map((_, i) => "i" + (i + 1)) }],
      knowledge: [{ kind: "steps", steps: ["Quan sát", "Kiểm tra"] }],
    };
    const parsed = validateLessonPackage(exercise);
    assert.deepEqual(parsed.issues, []);
    const id = await insertLessonV2(db, { subjectId, learnerId, day: "2026-11-12", lesson: parsed.lesson, now });
    const answers = Object.fromEntries(inputs.map(([item, answer], i) => ["i" + (i + 1), { answer: item.input === "code" ? answer : JSON.stringify(answer) }]));
    db.sqlite.prepare("UPDATE subjects SET limits=json_set(limits,'$.itemKinds',json('[\"choice\",\"short\"]')) WHERE id=?").run(subjectId);
    await saveDraft(db, learnerId, id, { revision: 0, answers }, now);
    const view = await readLessonV2(db, learnerId, id);
    assert.deepEqual(view.knowledge, exercise.knowledge);
    assert.deepEqual(view.draft, answers);
    assert.equal(view.items.length, 6);
    assert.ok(view.items.every(item => !("key" in item) && !("solution" in item.revealed)));
    await assert.rejects(readLessonV2(db, "someone-else", id), error => error.status === 404);
    const submitted = await submitLesson(db, learnerId, id, parseSubmission({
      clientSubmissionId: crypto.randomUUID(), draftRevision: 1, itemIds: Object.keys(answers),
    }), now);
    await queueSubmission(db, {}, learnerId, submitted.id, now);
    const graded = await readSubmission(db, learnerId, submitted.id);
    assert.deepEqual(graded.attempts.map(a => a.result), ["correct", "correct", "correct", "correct", "correct", null]);

    const client = { id: "v3-runner", scopes: ["jobs:assess"], purposes: ["submission"], triggers: ["on_demand"], learnerIds: [learnerId] };
    const runner = { name: "test", version: "1", model: "none" };
    const lease = { kinds: ["assess"], max: 1, runner, capabilities: ["local-grading"] };
    assert.deepEqual(await leaseJobs(db, client, lease, "test", now), []);
    const [work] = await leaseJobs(db, client, { ...lease, capabilities: [...lease.capabilities, "lesson-v3"] }, "test", now);
    assert.ok(work);
    const context = JSON.parse((await readJob(db, work.jobId)).context_snapshot);
    const code = context.attempts.find(attempt => attempt.input === "code");
    assert.equal(code.language, "rust");
    assert.equal(code.starter, "fn count() {}");
    assert.equal(code.answer, answers.i6.answer);
    assert.equal(context.attempts.filter(attempt => attempt.autoGrade).length, 5);
    assert.deepEqual(db.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.sqlite.close();
  }
});

test('lesson validation uses notebook item kinds and keeps language code blocks out', () => {
  const item = original.items.find(question => question.input === 'choice');
  const singleKind = {
    ...original, contract: 'lesson-package/3', knowledge: [],
    items: [{ ...item, id: 'i1' }],
    stages: [{ stage: 'independent', itemIds: ['i1'] }],
  };
  const language = { adaptive: true, frameworkKey: 'de-cefr', itemKinds: ['choice', 'cloze'] };
  assert.deepEqual(validateLessonPackage(singleKind, language).issues, []);
  const withCode = {
    ...singleKind, knowledge: [{ kind: 'code', language: 'text', code: 'Hallo', notes: [] }],
  };
  assert.deepEqual(validateLessonPackage(withCode, language).issues.map(issue => issue.path), ['/knowledge/0']);
  const math = { adaptive: true, frameworkKey: 'vn-gdpt-2018-toan', itemKinds: ['short', 'table'] };
  assert.deepEqual(validateLessonPackage(singleKind, math).issues.map(issue => issue.path), ['/items', '/items/0/input']);
});

const audio = {
  lang: 'de-DE', lines: [{ speaker: 'a', text: 'Wir gehen heute nach Hause.' }],
  rate: 0.8, maxPlays: 3, transcript: 'after_answer',
};

test('v3 accepts the same audio spec on every input and rejects runner audio references', () => {
  const basic = original.items.find(item => item.input === 'choice');
  const inputs = [
    basic,
    { input: 'short', key: text('Ja') },
    { input: 'long', rubric: [{ criterion: 'Đúng', points: 1 }, { criterion: 'Rõ', points: 1 }] },
    ...fixtures.map(([item]) => item),
    { input: 'code', language: 'rust', starter: '', lines: 6,
      rubric: [{ criterion: 'Đúng', points: 1 }, { criterion: 'Rõ', points: 1 }] },
  ];
  for (const item of inputs) assert.deepEqual(authoredLessonPackageV3.parse(lesson({ ...item, audio })).items[0].audio, audio);
  const extended = {...audio,lines:[{speaker:'a',text:'a'.repeat(301)},{speaker:'b',text:'b'.repeat(300)}]};
  assert.deepEqual(authoredLessonPackageV3.parse(lesson({...basic,audio:extended})).items[0].audio,extended);
  for (const invalid of [
    { lines: [] },
    { lines: Array(13).fill(audio.lines[0]) },
    { lines: [{ speaker: 'a', text: 'a'.repeat(601) }] },
    { lines: [{ speaker: 'c', text: 'Hallo' }] },
    { lang: 'de' }, { rate: 0.85 }, { maxPlays: 4 }, { transcript: 'always' },
    { audioRef: { hash: 'runner-hash' } },
  ]) assert.equal(authoredLessonPackageV3.safeParse(lesson({ ...basic, audio: { ...audio, ...invalid } })).success, false);
  assert.equal(authoredLessonPackageV3.safeParse(lesson({ ...basic, audio, audioRef: {} })).success, false);
});

test('dictation is a short answer and Chinese audio requires numbered pinyin', () => {
  const key = { type: 'dictation', text: '你好', ignore: ['punctuation'], pinyin: 'ni3 hao3' };
  const chinese = { ...audio, lang: 'zh-CN', lines: [{ speaker: 'a', text: '你好' }] };
  assert.deepEqual(lessonPackageV3.parse(lesson({ input: 'short', audio: chinese, key })).items[0].key, key);
  for (const pinyin of [undefined, 'nǐ hǎo', 'ni hao']) {
    assert.equal(lessonPackageV3.safeParse(lesson({ input: 'short', audio: chinese, key: { ...key, pinyin } })).success, false);
  }
  assert.equal(lessonPackageV3.safeParse(lesson({ input: 'long', audio: chinese, key })).success, false);
  assert.ok(lessonPackageV3.safeParse(lesson({
    input: 'short', audio, key: { type: 'dictation', text: 'daß', ignore: [], variants: [['dass', 'daß']] },
  })).success);
});
