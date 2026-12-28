import type { Db } from '../subjects/service.ts';

// An elapsed interval. Grading, a later completion, export and Berlin DST never move it.
export const listeningWindowMs = 168 * 60 * 60 * 1000;
export type PlaybackWindow = { unavailable?: 'expired' | 'unverified'; expiresAt?: string };
const canonicalAudioTime = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ',${column},'+0 seconds') IS ${column} AND ${column} IS NOT NULL`;

// l and s are server-owned lesson/submission rows. An empty submission, a foreign
// attempt or an unlinked retry must not mint another week of access. This read-only
// policy never authorizes a storage mutation.
const acceptedSubmission = `
  s.learner_id=l.user_id AND s.lesson_id=l.id
  AND ${canonicalAudioTime('s.created_at')} AND s.created_at<=l.completed_at
  AND EXISTS(SELECT 1 FROM attempts t WHERE t.submission_id=s.id)
  AND NOT EXISTS(
    SELECT 1 FROM attempts t LEFT JOIN lesson_items item
      ON item.lesson_id=t.lesson_id AND item.item_id=t.item_id
    WHERE t.submission_id=s.id AND (
      t.lesson_id IS NOT l.id OR t.learner_id IS NOT l.user_id OR t.subject_id IS NOT l.subject_id
      OR item.learner_id IS NOT l.user_id OR item.subject_id IS NOT l.subject_id
      OR t.created_at IS NOT s.created_at OR (t.attempt_no=1) IS NOT (t.retry_of IS NULL)
      OR (t.retry_of IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM attempts prior WHERE prior.id=t.retry_of
         AND prior.lesson_id=t.lesson_id AND prior.item_id=t.item_id AND prior.subject_id=t.subject_id
         AND prior.learner_id=t.learner_id AND prior.attempt_no=t.attempt_no-1
         AND prior.submission_id<>s.id AND prior.created_at<=t.created_at))
    ))`;

/** Access is per lesson, never per digest. An open lesson, including an undo
 * before expiry, can continue. A completed submission starts the review clock.
 * Grading/dispute holds protect storage, they cannot renew an expired URL. */
export async function playbackWindow(db: Db, learner: string, lesson: string, at: Date, scoped?: boolean, legacyHash?: string): Promise<PlaybackWindow> {
  const unknown = { unavailable: 'unverified' } as const;
  if (!Number.isFinite(+at)) return unknown;
  // Reader and byte routes know the storage layout. Actions also need the
  // irreversible stop after restore, even if a clock goes back before expiry.
  // Older, unscoped schemas need not have the retirement ledger.
  const checkStopped = scoped ?? !!(await db.prepare(`SELECT 1 FROM lesson_items i
    JOIN audio_assets a ON (a.hash=i.audio_hash_f OR a.hash=i.audio_hash_m)
    WHERE i.lesson_id=? AND i.learner_id=? AND substr(a.r2_key,1,10)='audio/les_' LIMIT 1`)
    .bind(lesson, learner).first());
  // Legacy bare URLs are safe only while every reference for this learner
  // is playable. One indexed query covers them all. Named URLs are independent.
  const selection = legacyHash ? `l.id IN (
    SELECT i.lesson_id FROM lesson_items i WHERE i.learner_id=?2 AND i.stimulus='audio'
      AND (i.audio_hash_f=?1 OR i.audio_hash_m=?1))` : 'l.id=?1';
  type Row = {id: string; completed_at: string | null; stopped: number; invalid: number; latest: string | null};
  const query = db.prepare(`SELECT l.id, l.completed_at,
    ${checkStopped ? 'EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.lesson_id=l.id AND r.dispatched_at IS NOT NULL)' : '0'} AS stopped,
    (SELECT max(s.created_at) FROM submissions s WHERE s.lesson_id=l.id) AS latest,
    CASE WHEN l.completed_at IS NOT NULL THEN
      NOT (${canonicalAudioTime('l.completed_at')}) OR l.completed_at>?3
      OR EXISTS(SELECT 1 FROM submissions s WHERE s.lesson_id=l.id AND NOT (${acceptedSubmission}))
      OR EXISTS(SELECT 1 FROM attempts t LEFT JOIN submissions sub ON sub.id=t.submission_id
          WHERE t.lesson_id=l.id AND sub.lesson_id IS NOT l.id)
    ELSE 0 END AS invalid
    FROM learning_lessons l WHERE ${selection} AND l.user_id=?2`)
    .bind(legacyHash ?? lesson, learner, at.toISOString());
  const rows = legacyHash ? (await query.all<Row>()).results ?? [] : [await query.first<Row>()];
  if (!rows.some(row => row?.id === lesson)) return unknown;
  let until = Infinity;
  for (const row of rows) {
    if (row?.stopped) return { unavailable: 'expired' };
    if (!row || row.invalid) return unknown;
    if (!row.completed_at) continue;
    if (!row.latest) return unknown;
    until = Math.min(until, Date.parse(row.latest) + listeningWindowMs);
  }
  if (until === Infinity) return {};
  if (!Number.isFinite(until)) return unknown;
  return +at >= until ? { unavailable: 'expired' } : { expiresAt: new Date(until).toISOString() };
}
