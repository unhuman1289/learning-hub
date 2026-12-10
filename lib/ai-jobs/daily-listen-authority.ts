import { z } from 'zod/v4';
import { parseGoalListenBookPins } from '../audio/goal-listen-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { notebookLanguageSql } from '../subjects/intent.ts';
import type { Job } from './context/common.ts';

export type DailyListeningBindings = { OPENAI_GOAL_LISTEN_DAILY_PINS?: string; OPENAI_GOAL_LISTEN_BOOK_PINS?: string };
const ownerId=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const dailyListeningBasis = z.strictObject({
  epoch:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  skillId:z.string().regex(/^sk_[A-Za-z0-9]{6,40}$/),
  skillKey:z.string().regex(/^[a-z0-9-]{1,80}$/),
  skillUpdatedAt:z.string().regex(/^[A-Za-z0-9.:+_-]{1,50}$/),
});
export type DailyListeningBasis = z.infer<typeof dailyListeningBasis>;
const dailyPin=z.strictObject({
  learnerId:ownerId,subjectId:ownerId,locale:z.enum(['de-DE','zh-CN']),
  goalHash:z.string().regex(/^[0-9a-f]{64}$/),basis:dailyListeningBasis,
});
export type DailyListeningPin = z.infer<typeof dailyPin>;
const pinnedBooks=z.strictObject({version:z.literal(1),books:z.array(dailyPin).min(1).max(2)});

/** Absent/unlisted preserves the old path; any explicit malformed/stale authorization fails closed. */
export function dailyListeningPin(raw: string | undefined,job:Pick<Job,'purpose'|'learner_id'|'subject_id'>,legacyRaw?:string):DailyListeningPin|null|undefined {
  if (job.purpose!=='daily'||raw===undefined) return undefined;
  if (raw.length>2048) return null;
  try {
    const value:unknown=JSON.parse(raw);
    const parsed=pinnedBooks.safeParse(value);
    if(!parsed.success || raw.replace(/[ \t\r\n]+/g,'')!==JSON.stringify(value) ||
       new Set(parsed.data.books.map(book=>book.subjectId)).size!==parsed.data.books.length) return null;
    const pin=parsed.data.books.find(book=>book.subjectId===job.subject_id);
    if (!pin) return undefined;
    const legacy = parseGoalListenBookPins(legacyRaw);
    // Daily authority must not expand the two-book mixed-goal exception.
    if (pin.learnerId!==job.learner_id || legacy===null ||
        new Set([...parsed.data.books,...(legacy ?? [])].map(book=>book.subjectId)).size>2) return null;
    return pin;
  } catch { return null; }
}

export const dailyListeningAuthoritySql = (subject:string) =>
  `${subject}.goal_listen_epoch=? AND ${notebookLanguageSql(subject)}=? AND EXISTS(
    SELECT 1 FROM skills sk WHERE sk.id=? AND sk.key=? AND sk.updated_at=? AND sk.status='active'
      AND sk.learner_id=${subject}.learner_id AND sk.subject_id=${subject}.id)`;

export const dailyListeningAuthorityArgs = (pin:DailyListeningPin) =>
  [pin.basis.epoch,pin.locale,pin.basis.skillId,pin.basis.skillKey,pin.basis.skillUpdatedAt];

export async function verifiedDailyListeningPin(db:EvidenceDb,bindings:DailyListeningBindings,job:Job) {
  const pin=dailyListeningPin(bindings.OPENAI_GOAL_LISTEN_DAILY_PINS,job,bindings.OPENAI_GOAL_LISTEN_BOOK_PINS);
  if(!pin) return pin;
  return await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=?
    AND ${dailyListeningAuthoritySql('s')}`).bind(job.subject_id,job.learner_id,...dailyListeningAuthorityArgs(pin)).first() ? pin : null;
}

/** One approved comprehension skill must receive the entire listening item's evidence. */
export function dailyListeningItemBound(
  basis: DailyListeningBasis, item: {skills?:unknown;rubric?:unknown}, mappedSkill:unknown, skillChanges: unknown,
): boolean {
  const criteria = item.rubric === undefined ? [] : item.rubric;
  return mappedSkill === basis.skillId && Array.isArray(item.skills) && item.skills.length === 1 &&
    item.skills[0] === basis.skillId && Array.isArray(criteria) &&
    criteria.every(criterion => criterion && typeof criterion==='object' &&
      (criterion.skill === undefined || criterion.skill === basis.skillId)) &&
    Array.isArray(skillChanges) && skillChanges.every(change => change && typeof change==='object' &&
      (change.op === 'add' ? change.key !== basis.skillKey : change.skillId !== basis.skillId));
}
