-- Default-off metadata witness for future, freshly rendered Goal recordings.
-- The old bank remains outside this cohort. No action or provider call here.
CREATE VIEW scoped_goal_retirement_lesson AS
SELECT l.id AS lesson_id,j.id AS job_id FROM learning_lessons l
JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=l.user_id AND j.subject_id=l.subject_id
JOIN goal_assignments g ON g.lesson_id=l.id AND g.job_id=j.id AND g.learner_id=l.user_id AND g.subject_id=l.subject_id
WHERE l.package_version='3' AND j.kind='plan' AND j.assignment_protocol=1
 AND j.status='succeeded' AND j.purpose IN ('daily','request') AND json_valid(j.context_snapshot) AND json_valid(j.outcome)
 AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1
 AND json_extract(j.outcome,'$.goalAssignment.protocol')=1
 AND json_extract(j.outcome,'$.goalAssignment.delivery.lessonId')=l.id
 AND json_extract(j.outcome,'$.goalAssignment.delivery.metadataHash')=g.metadata_hash
 AND NOT EXISTS(SELECT 1 FROM lesson_engine_seals e WHERE e.lesson_id=l.id AND e.goal_metadata_hash IS NOT g.metadata_hash)
 AND (SELECT count(*) FROM lesson_items i WHERE i.lesson_id=l.id AND i.stimulus='audio')=1
 AND json_array_length(j.outcome,'$.goalAssignment.delivery.audioRefs')=1
 AND EXISTS(SELECT 1 FROM lesson_items i JOIN scoped_audio_versions f ON f.hash=i.audio_hash_f
   JOIN scoped_audio_versions m ON m.hash=i.audio_hash_m
   WHERE i.lesson_id=l.id AND i.stimulus='audio' AND i.origin='plan'
    AND f.lesson_id=l.id AND m.lesson_id=l.id AND f.origin_job_id=j.id AND m.origin_job_id=j.id
    AND f.voice_role='f' AND m.voice_role='m'
    AND f.byte_sha256<>m.byte_sha256 AND f.object_version<>m.object_version
    AND json_extract(j.outcome,'$.goalAssignment.delivery.audioRefs[0]')=json_array(i.item_id,f.hash,m.hash));
--> statement-breakpoint
-- Preserve the exact origin receipt while a native deletion is in flight.
CREATE TRIGGER retirement_goal_origin_update BEFORE UPDATE ON ai_jobs
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN learning_lessons l ON l.id=f.lesson_id
 WHERE l.origin_job_id=OLD.id OR l.origin_job_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_goal_origin_delete BEFORE DELETE ON ai_jobs
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN learning_lessons l ON l.id=f.lesson_id
 WHERE l.origin_job_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
-- Preserve the existing listening seal validation for all legacy jobs.
-- Fresh marked Goal jobs must instead prove exact scoped version and claim.
DROP TRIGGER lesson_engine_listening_assets;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_listening_assets BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=NEW.lesson_id AND json_extract(l.payload,'$.listeningRevision')=1)
AND (
  NOT EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=NEW.lesson_id AND i.stimulus='audio')
  OR EXISTS(SELECT 1 FROM lesson_items i
     LEFT JOIN audio_assets f ON f.hash=i.audio_hash_f
     LEFT JOIN audio_assets m ON m.hash=i.audio_hash_m
     WHERE i.lesson_id=NEW.lesson_id AND i.stimulus='audio' AND (
       f.hash IS NULL OR m.hash IS NULL OR length(f.hash)<>64 OR length(m.hash)<>64
       OR f.hash GLOB '*[^0-9a-f]*' OR m.hash GLOB '*[^0-9a-f]*'
       OR f.lang IS NOT json_extract(i.payload,'$.audio.lang') OR m.lang<>f.lang
       OR f.rate IS NOT json_extract(i.payload,'$.audio.rate') OR m.rate<>f.rate
       OR NOT EXISTS(SELECT 1 FROM learning_lessons l LEFT JOIN ai_jobs j ON j.id=l.origin_job_id WHERE l.id=NEW.lesson_id AND (
         (coalesce(json_extract(j.context_snapshot,'$.goalFreshAudio'),0)<>1 AND f.r2_key IN ('audio/'||f.hash||'.wav','audio/'||f.hash||'.aac','audio/'||f.hash||'.m4a'))
         OR (j.assignment_protocol=1 AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1 AND
           EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
             WHERE v.hash=f.hash AND v.lesson_id=l.id AND v.origin_job_id=j.id AND v.object_key=f.r2_key AND v.bytes=f.bytes AND v.voice_role='f'))))
       OR NOT EXISTS(SELECT 1 FROM learning_lessons l LEFT JOIN ai_jobs j ON j.id=l.origin_job_id WHERE l.id=NEW.lesson_id AND (
         (coalesce(json_extract(j.context_snapshot,'$.goalFreshAudio'),0)<>1 AND m.r2_key IN ('audio/'||m.hash||'.wav','audio/'||m.hash||'.aac','audio/'||m.hash||'.m4a'))
         OR (j.assignment_protocol=1 AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1 AND
           EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
             WHERE v.hash=m.hash AND v.lesson_id=l.id AND v.origin_job_id=j.id AND v.object_key=m.r2_key AND v.bytes=m.bytes AND v.voice_role='m'))))
       OR f.bytes<=0 OR m.bytes<=0 OR f.duration_ms<=0 OR m.duration_ms<=0
       OR max(f.duration_ms,m.duration_ms) IS NOT json_extract(i.payload,'$.audio.durationMs')
     ))
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
