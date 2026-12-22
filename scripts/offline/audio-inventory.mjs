// One synchronous SQLite connection, exposed only as { get(sql, ...bindings) }.
// No archive source in this scope. Null means unknown, even for an empty sample.
export function audioInventory(reader, asOf) {
  if (reader.get('SELECT query_only FROM pragma_query_only').query_only !== 1)
    throw new Error('Inventory requires SQLite query_only');
  const now = asOf.toISOString();
  const cutoff = new Date(asOf.getTime() - 168 * 3600000).toISOString();
  const counts = reader.get(`
    WITH clock AS (SELECT ? AS stamp, ? AS cutoff),
    items AS (
      SELECT i.lesson_id, i.item_id, i.learner_id, i.subject_id, i.audio_hash_f, i.audio_hash_m,
             l.completed_at
      FROM lesson_items i JOIN learning_lessons l ON l.id=i.lesson_id AND l.user_id=i.learner_id
      WHERE i.stimulus='audio'
    ),
    slots AS (
      SELECT lesson_id,item_id,'f' role,audio_hash_f hash FROM items
      UNION ALL
      SELECT lesson_id,item_id,'m',audio_hash_m FROM items
    ),
    lesson_links AS (SELECT DISTINCT lesson_id,hash,completed_at FROM slots JOIN items USING(lesson_id,item_id) WHERE hash IS NOT NULL),
    work AS (
      SELECT a.id,a.lesson_id,a.item_id,a.submission_id,a.learner_id,a.status,
             g.id AS grade_id
      FROM items i JOIN attempts a ON a.lesson_id=i.lesson_id AND a.item_id=i.item_id
        AND a.learner_id=i.learner_id AND a.subject_id=i.subject_id
      LEFT JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
    ),
    attempt_links AS (
      SELECT DISTINCT w.id,w.status,s.hash FROM work w JOIN slots s USING(lesson_id,item_id)
      WHERE s.hash IS NOT NULL
    ),
    dates AS (
      SELECT s.lesson_id,s.id,s.status,
        CASE WHEN s.status='graded' AND min(w.status='graded' AND w.grade_id IS NOT NULL)=1
          AND strftime('%Y-%m-%dT%H:%M:%fZ',s.created_at,'+0 seconds')=s.created_at
          AND strftime('%Y-%m-%dT%H:%M:%fZ',s.graded_at,'+0 seconds')=s.graded_at
          AND s.created_at<=s.graded_at AND s.graded_at<=clock.stamp
          THEN s.created_at END AS verified
      FROM work w JOIN submissions s ON s.id=w.submission_id AND s.lesson_id=w.lesson_id
        AND s.learner_id=w.learner_id CROSS JOIN clock
      GROUP BY s.lesson_id,s.id
    ),
    latest AS (
      SELECT lesson_id,max(verified) stamp FROM dates GROUP BY lesson_id
      HAVING count(verified)=count(*)
    ),
    evidence AS (
      SELECT a.hash,d.byte_sha256 digest,v.hash receipt
      FROM audio_assets a LEFT JOIN audio_asset_digests d ON d.hash=a.hash
      LEFT JOIN listening_original_voices v ON v.hash=a.hash
    )
    SELECT
      (SELECT count(*) FROM evidence) AS catalogAssets,
      (SELECT count(*) FROM evidence WHERE receipt IS NULL) AS withoutOriginalReceipt,
      (SELECT count(*) FROM evidence WHERE digest IS NULL) AS withoutDigestRow,
      (SELECT count(*) FROM evidence WHERE receipt IS NULL AND digest IS NOT NULL) AS digestOnly,
      (SELECT count(*) FROM items) AS audioItems,
      (SELECT count(DISTINCT lesson_id) FROM items) AS lessons,
      (SELECT count(DISTINCT lesson_id) FROM items WHERE completed_at IS NULL) AS openLessons,
      (SELECT count(*) FROM slots WHERE role='f' AND hash IS NOT NULL) AS femaleLinks,
      (SELECT count(*) FROM slots WHERE role='m' AND hash IS NOT NULL) AS maleLinks,
      (SELECT count(*) FROM slots WHERE hash IS NULL) AS missingVoiceSlots,
      (SELECT count(DISTINCT s.hash) FROM slots s LEFT JOIN evidence e USING(hash)
         WHERE s.hash IS NOT NULL AND e.hash IS NULL) AS unlistedHashes,
      (SELECT count(*) FROM lesson_links) AS lessonAssetPairs,
      (SELECT count(*) FROM (SELECT hash FROM lesson_links GROUP BY hash HAVING count(*)>1)) AS sharedHashes,
      (SELECT count(*) FROM work) AS attempts,
      (SELECT count(*) FROM attempt_links) AS attemptAssetPairs,
      (SELECT count(*) FROM lesson_links WHERE completed_at IS NULL) AS openLessonAssetPairs,
      (SELECT count(*) FROM attempt_links WHERE status='pending') AS pendingAttemptAssetPairs,
      (SELECT count(*) FROM work WHERE status='pending') AS pendingAttempts,
      (SELECT count(*) FROM dates WHERE status='grading') AS gradingSubmissions,
      (SELECT count(*) FROM dates WHERE verified IS NOT NULL) AS verifiedSubmissions,
      (SELECT count(*) FROM dates WHERE verified IS NULL) AS unverifiedSubmissions,
      (SELECT count(*) FROM latest,clock WHERE latest.stamp=clock.cutoff) AS latestAt168h,
      (SELECT count(*) FROM latest,clock WHERE latest.stamp<clock.cutoff) AS latestOver168h,
      (SELECT count(*) FROM latest,clock WHERE latest.stamp>clock.cutoff) AS latestUnder168h,
      (SELECT count(DISTINCT lesson_id) FROM items LEFT JOIN latest USING(lesson_id)
         WHERE latest.stamp IS NULL) AS lessonsWithoutVerifiedTimeline
  `, now, cutoff);
  return { ...counts, externalArchiveReferences: null };
}
