import { playbackWindow } from '../audio/playback-window.ts';
import { pendingRevisitItem } from './revisit-help.ts';
import type {EvidenceDb} from '../evidence/submit.ts';
import {roadmapProgressWrite} from '../roadmap/progress.ts';
import {addDays} from '../learner-model/rules.ts';
import { ApiError } from '../api-error.ts';
import { berlinDay } from '../daily-policy.ts';
import type { LessonItemAny } from '../contracts/lesson-package-v3.ts';
import type { Db } from '../subjects/service.ts';
import type { Support } from './store.ts';

export type DraftAnswers = Record<string, { answer: string; attachmentIds?: string[] }>;
export type RevealLevel = 'hint1' | 'hint2' | 'solution';

const levels: RevealLevel[] = ['hint1', 'hint2', 'solution'];
const ITEM_ID = /^i\d{1,2}$/;
const ATTACHMENT_ID = /^img_[0-9a-f]{20}$/;
const MAX_ANSWER = 8000;

const bad = (message: string) => new ApiError(400, message);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

async function lessonRow(db: Db, learnerId: string, lessonId: string) {
  const row = await db.prepare(`SELECT id, draft, draft_revision, support, listen_log, completed_at,
    json_extract(payload,'$.listeningRevision') AS listening_revision FROM learning_lessons WHERE id = ? AND user_id = ? AND package_version IN ('2','3')`)
    .bind(lessonId, learnerId).first<{ id: string; draft: string; draft_revision: number; support: string; listen_log: string; completed_at: string | null; listening_revision: 1 | null }>();
  if (!row) throw new ApiError(404, 'Không tìm thấy bài.');
  return row;
}

async function itemIds(db: Db, lessonId: string) {
  const { results = [] } = await db.prepare('SELECT item_id FROM lesson_items WHERE lesson_id = ?').bind(lessonId).all<{ item_id: string }>();
  return new Set(results.map((row) => row.item_id));
}

export function parseDraft(body: unknown): { revision: number; answers: DraftAnswers } {
  if (!isRecord(body) || !Number.isInteger(body.revision) || (body.revision as number) < 0 || !isRecord(body.answers)) throw bad('Nháp không hợp lệ.');
  const entries = Object.entries(body.answers);
  if (entries.length > 25) throw bad('Nháp có quá nhiều câu.');
  const answers: DraftAnswers = {};
  for (const [itemId, value] of entries) {
    if (!ITEM_ID.test(itemId) || !isRecord(value) || typeof value.answer !== 'string' || value.answer.length > MAX_ANSWER) throw bad(`Câu trả lời ${itemId} không hợp lệ.`);
    const attachmentIds = value.attachmentIds;
    if (attachmentIds !== undefined && (!Array.isArray(attachmentIds) || attachmentIds.length > 4 || !attachmentIds.every((id) => typeof id === 'string' && ATTACHMENT_ID.test(id)))) {
      throw bad(`Ảnh của câu ${itemId} không hợp lệ.`);
    }
    answers[itemId] = attachmentIds?.length ? { answer: value.answer, attachmentIds: attachmentIds as string[] } : { answer: value.answer };
  }
  return { revision: body.revision as number, answers };
}

/** Replaces the whole draft only while the lesson is open at the editor's revision. */
export async function saveDraft(db: Db, learnerId: string, lessonId: string, input: { revision: number; answers: DraftAnswers }, now = new Date()) {
  await lessonRow(db, learnerId, lessonId);
  const known = await itemIds(db, lessonId);
  const unknown = Object.keys(input.answers).find((itemId) => !known.has(itemId));
  if (unknown) throw bad(`Bài không có câu ${unknown}.`);
  const result = await db.prepare(`UPDATE learning_lessons SET draft = ?, draft_revision = draft_revision + 1, updated = ?
      WHERE id = ? AND user_id = ? AND package_version IN ('2','3') AND draft_revision = ? AND completed_at IS NULL`)
    .bind(JSON.stringify(input.answers), now.toISOString(), lessonId, learnerId, input.revision).run();
  if (!result.meta.changes) {
    const current = await lessonRow(db, learnerId, lessonId);
    if (current.completed_at) throw new ApiError(409, 'Bài đã hoàn thành. Mở lại bài để tiếp tục lưu nháp.', 'lesson_completed');
    throw new ApiError(409, 'Nháp đã được lưu từ thiết bị khác. Tải lại để xem bản mới nhất; câu đang viết vẫn còn trên trang.', 'revision_conflict');
  }
  return { revision: input.revision + 1 };
}

/**
 * Opens the next hint or the solution. The support level is written before the content is returned,
 * so a reveal is always recorded (it decides how strong the evidence is, DATA-MODEL §3.1), and it never goes down.
 */
export async function reveal(db: Db, learnerId: string, lessonId: string, itemId: string, level: unknown) {
  if (!levels.includes(level as RevealLevel)) throw bad('Mức gợi ý không hợp lệ.');
  const item = await readItem(db, learnerId, lessonId, itemId, true);
  const wanted = level as RevealLevel;
  if (await db.prepare(`SELECT 1 FROM learning_lessons l WHERE l.id=? AND l.user_id=?
      AND (${pendingRevisitItem})=?`).bind(lessonId,learnerId,itemId).first())
    throw new ApiError(409, 'Lời giải sẽ có sau khi câu tự làm được chấm.');
  if (wanted === 'hint1' && item.hints.length < 1) throw bad('Câu này không có gợi ý.');
  if (wanted === 'hint2' && item.hints.length < 2) throw bad('Câu này không có gợi ý thứ hai.');
  const next = (await writeSupport(db, learnerId, lessonId, itemId, wanted, { openItem: true }))!;
  const shown = next === 'solution' ? item.hints : next === 'hint2' ? item.hints.slice(0, 2) : item.hints.slice(0, 1);
  return { support: next, hints: shown, ...(next === 'solution' ? { solution: item.solution, ...(item.explanation ? { explanation: item.explanation } : {}) } : {}) };
}

async function readItem(db: Db, learnerId: string, lessonId: string, itemId: string, eligible = false) {
  const row = await db.prepare(`SELECT payload FROM lesson_items WHERE lesson_id=? AND item_id=? AND learner_id=? ${eligible ? "AND flag IS NOT 'item_void'" : ''}`)
    .bind(lessonId, itemId, learnerId).first<{ payload: string }>();
  if (!row) throw new ApiError(404, 'Không tìm thấy câu.');
  return JSON.parse(row.payload) as LessonItemAny;
}

function raiseSupport(support: Support, itemId: string, wanted: RevealLevel) {
  const current = support[itemId];
  const next = levels.indexOf(current) > levels.indexOf(wanted) ? current : wanted;
  support[itemId] = next;
  return next;
}

async function writeSupport(db: Db, learnerId: string, lessonId: string, itemId: string, wanted: RevealLevel, {
  beforeAnswer = false, openItem = false, playbackAt,
}: { beforeAnswer?: boolean; openItem?: boolean; playbackAt?: Date } = {}) {
  for (let retry = 0; retry < 3; retry++) {
    const row = await lessonRow(db, learnerId, lessonId);
    if (playbackAt) await requirePlayback(db, learnerId, lessonId, playbackAt);
    if (openItem && row.completed_at) throw new ApiError(409, 'Bài đã xong.', 'lesson_completed');
    const support = JSON.parse(row.support) as Support;
    const current = support[itemId];
    const next = raiseSupport(support, itemId, wanted);
    if (beforeAnswer && await db.prepare('SELECT 1 FROM attempts WHERE lesson_id=? AND item_id=? AND learner_id=? LIMIT 1')
      .bind(lessonId, itemId, learnerId).first()) return current;
    if (next === current) return next;

    // The submission gate checks the same support snapshot. Only one ordering can commit.
    const unanswered = beforeAnswer
      ? 'AND NOT EXISTS (SELECT 1 FROM attempts WHERE lesson_id=? AND item_id=? AND learner_id=?)' : '';
    const eligible = openItem ? `AND completed_at IS NULL AND EXISTS (SELECT 1 FROM lesson_items
      WHERE lesson_id=? AND item_id=? AND learner_id=? AND flag IS NOT 'item_void')` : '';
    const scope = [lessonId, itemId, learnerId];
    const result = await db.prepare(`UPDATE learning_lessons SET support=? WHERE id=? AND user_id=? AND support=? ${unanswered} ${eligible}
      ${playbackAt ? 'AND completed_at IS ?' : ''}`)
      .bind(JSON.stringify(support), lessonId, learnerId, row.support, ...(beforeAnswer ? scope : []), ...(openItem ? scope : []),
        ...(playbackAt ? [row.completed_at] : [])).run();
    if (result.meta.changes) return next;
  }
  throw new ApiError(409, 'Gợi ý vừa thay đổi. Thử lại.');
}

/** Records support even for items with no authored hints. */
export async function recordSupport(db: Db, learnerId: string, lessonId: string, itemId: string, level: RevealLevel, beforeAnswer = false) {
  await readItem(db, learnerId, lessonId, itemId);
  return writeSupport(db, learnerId, lessonId, itemId, level, { beforeAnswer });
}

async function requirePlayback(db: Db, learnerId: string, lessonId: string, at: Date) {
  const window = await playbackWindow(db, learnerId, lessonId, at);
  if (window.unavailable) throw new ApiError(409,
    window.unavailable === 'expired' ? 'Đã hết hạn nghe lại. Bài làm và điểm vẫn được giữ.' : 'Chưa xác nhận được thời hạn nghe lại.',
    window.unavailable === 'expired' ? 'audio_retirement_expired' : 'audio_unverified');
}

export async function revealListening(db: Db, learnerId: string, lessonId: string, itemId: string, level: 'slow' | 'extra' | 'transcript', at = new Date()) {
  const { audio } = await readItem(db, learnerId, lessonId, itemId);
  if (!audio) throw bad('Câu này không có âm thanh.');
  if (level !== 'transcript') {
    return { support: await writeSupport(db, learnerId, lessonId, itemId, 'hint1', { playbackAt: at }) };
  }
  const lesson = await lessonRow(db, learnerId, lessonId);
  if (lesson.listening_revision === 1) {
    const access = await db.prepare(`SELECT
      EXISTS(SELECT 1 FROM learner_settings WHERE user_id=?1 AND json_type(preferences,'$.replaceAudioWithText')='true') AS text_preference,
      EXISTS(SELECT 1 FROM attempts WHERE lesson_id=?2 AND item_id=?3 AND learner_id=?1) AS answered`)
      .bind(learnerId, lessonId, itemId).first<{text_preference:number; answered:number}>();
    if (!access?.text_preference && (audio.transcript === 'never' || !access?.answered))
      throw new ApiError(403, 'Lời thoại có thể mở sau khi đã nộp câu trả lời.');
    // Preserve the first attempt and record transcript exposure for subsequent answers.
    const support = await writeSupport(db, learnerId, lessonId, itemId, 'hint2');
    return { transcript: audio.lines.map(line => line.text).join('\n'), support };
  }
  if (audio.transcript === 'never') {
    const row = await db.prepare("SELECT 1 FROM learner_settings WHERE user_id=? AND json_type(preferences,'$.replaceAudioWithText')='true'")
      .bind(learnerId).first();
    if (!row) throw new ApiError(403, 'Câu này không mở lời thoại.');
  }
  const support = await writeSupport(db, learnerId, lessonId, itemId, 'hint2', { beforeAnswer: true });
  return { transcript: audio.lines.map(line => line.text).join('\n'), support };
}

export async function recordListeningPlay(db: Db, learnerId: string, lessonId: string, itemId: string, slow = false, at = new Date()) {
  const { audio } = await readItem(db, learnerId, lessonId, itemId);
  if (!audio) throw bad('Câu này không có âm thanh.');
  for (let retry = 0; retry < 3; retry++) {
    const row = await lessonRow(db, learnerId, lessonId);
    await requirePlayback(db, learnerId, lessonId, at);
    const log = JSON.parse(row.listen_log) as Record<string, number>;
    const plays = log[itemId] = (log[itemId] ?? 0) + 1;
    const support = JSON.parse(row.support) as Support;
    if (slow || plays > audio.maxPlays) raiseSupport(support, itemId, 'hint1');
    const result = await db.prepare(`UPDATE learning_lessons SET listen_log=?, support=?
      WHERE id=? AND user_id=? AND listen_log=? AND support=? AND completed_at IS ?`)
      .bind(JSON.stringify(log), JSON.stringify(support), lessonId, learnerId, row.listen_log, row.support, row.completed_at).run();
    if (result.meta.changes) return { plays, support: support[itemId] };
  }
  throw new ApiError(409, 'Lượt nghe vừa thay đổi. Tải lại bài.');
}

/** "Để mai": hides the lesson from today's desk until the next Berlin day. */
export async function snooze(db: Db, learnerId: string, lessonId: string, now = new Date()) {
  await lessonRow(db, learnerId, lessonId);
  const tomorrow = addDays(berlinDay(now),1);
  await db.prepare('UPDATE learning_lessons SET snoozed_until = ? WHERE id = ? AND user_id = ?').bind(tomorrow, lessonId, learnerId).run();
  return { snoozedUntil: tomorrow };
}

/** Completion is a learner action, independent of grades; uses the current server timestamp. */
export async function completeLesson(db:EvidenceDb,learnerId:string,id:string,completed:boolean,expectedUpdated:string,now=new Date()){
 if (!completed && await db.prepare("SELECT 1 FROM lesson_items WHERE lesson_id=? AND learner_id=? AND stimulus='audio' LIMIT 1")
    .bind(id,learnerId).first()) {
   const window = await playbackWindow(db,learnerId,id,now);
   // Match the database fence's error contract, including on legacy keys.
   if (window.unavailable === 'expired') throw Error('audio_retirement_expired');
   if (window.unavailable) throw new ApiError(409,'Chưa xác nhận được thời hạn nghe lại.','audio_unverified');
 }
 const stamp=now.toISOString();
 const write=db.prepare(`UPDATE learning_lessons AS l SET completed_at=CASE WHEN ?1=1 THEN COALESCE(completed_at,?2) ELSE NULL END,
   updated=?2 WHERE l.id=?3 AND l.user_id=?4 AND l.package_version IN ('2','3') AND l.updated=?5
   AND (?1=0 OR NOT EXISTS(SELECT 1 FROM language_assignments a JOIN language_journey_steps st ON st.assignment_id=a.id
     WHERE a.reader_lesson_id=l.id) OR EXISTS(SELECT 1 FROM attempts att
       WHERE att.lesson_id=l.id AND att.learner_id=l.user_id AND att.status<>'void'))`)
   .bind(completed?1:0,stamp,id,learnerId,expectedUpdated);
 const [result]=await db.batch(completed?[write,roadmapProgressWrite(db,learnerId,id,now,'updated=?',[stamp])]:[write]) as {meta:{changes:number}}[];
 if(!result.meta.changes)throw new ApiError(409,'Bài đã đổi. Tải lại trước khi đánh dấu.');
 const row=await db.prepare('SELECT completed_at,updated,subject_id FROM learning_lessons WHERE id=? AND user_id=?').bind(id,learnerId).first<{completed_at:string|null;updated:string;subject_id:string|null}>();
 return {completedAt:row!.completed_at,updated:row!.updated,completed};
}
