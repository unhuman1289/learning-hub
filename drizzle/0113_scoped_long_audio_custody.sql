-- Default-off long retention groundwork. The archive is in the existing
-- UPLOADS namespace; exact one-use archive write custody is stored in D1.
CREATE TABLE scoped_long_audio_custody (
  hash text PRIMARY KEY NOT NULL REFERENCES scoped_audio_versions(hash),
  lesson_id text NOT NULL,
  original_key text NOT NULL,
  original_version text NOT NULL,
  archive_key text NOT NULL UNIQUE,
  claimed_at text NOT NULL,
  archive_version text,
  confirmed_at text,
  original_delete_dispatched_at text,
  archive_delete_dispatched_at text,
  original_absent_at text,
  archive_absent_at text,
  CHECK((archive_version IS NULL)=(confirmed_at IS NULL)),
  CHECK(original_delete_dispatched_at IS NULL OR confirmed_at IS NOT NULL),
  CHECK(archive_delete_dispatched_at IS NULL OR confirmed_at IS NOT NULL),
  CHECK(original_absent_at IS NULL OR original_delete_dispatched_at IS NOT NULL AND original_absent_at>=original_delete_dispatched_at),
  CHECK(archive_absent_at IS NULL OR archive_delete_dispatched_at IS NOT NULL AND archive_absent_at>=archive_delete_dispatched_at)
);
--> statement-breakpoint
CREATE TRIGGER scoped_long_custody_exact BEFORE INSERT ON scoped_long_audio_custody
WHEN NOT EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c ON c.hash=v.hash
  JOIN listening_original_voices o ON o.hash=v.hash
  WHERE v.hash=NEW.hash AND v.lesson_id=NEW.lesson_id AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key
   AND c.origin_job_id=v.origin_job_id AND o.object_key=v.object_key AND o.object_version=v.object_version
   AND o.byte_sha256=v.byte_sha256 AND o.bytes=v.bytes AND o.voice_role=v.voice_role
   AND v.object_key=NEW.original_key AND v.object_version=NEW.original_version)
BEGIN SELECT RAISE(ABORT,'scoped_long_custody_exact'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_long_custody_sticky BEFORE UPDATE ON scoped_long_audio_custody
WHEN NEW.hash IS NOT OLD.hash OR NEW.lesson_id IS NOT OLD.lesson_id OR NEW.original_key IS NOT OLD.original_key
  OR NEW.original_version IS NOT OLD.original_version OR NEW.archive_key IS NOT OLD.archive_key OR NEW.claimed_at IS NOT OLD.claimed_at
  OR OLD.archive_version IS NOT NULL AND NEW.archive_version IS NOT OLD.archive_version
  OR OLD.confirmed_at IS NOT NULL AND NEW.confirmed_at IS NOT OLD.confirmed_at
  OR OLD.original_delete_dispatched_at IS NOT NULL AND NEW.original_delete_dispatched_at IS NOT OLD.original_delete_dispatched_at
  OR OLD.archive_delete_dispatched_at IS NOT NULL AND NEW.archive_delete_dispatched_at IS NOT OLD.archive_delete_dispatched_at
  OR OLD.original_absent_at IS NOT NULL AND NEW.original_absent_at IS NOT OLD.original_absent_at
  OR OLD.archive_absent_at IS NOT NULL AND NEW.archive_absent_at IS NOT OLD.archive_absent_at
BEGIN SELECT RAISE(ABORT,'scoped_long_custody_sticky'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_long_custody_no_reuse BEFORE DELETE ON scoped_long_audio_custody
BEGIN SELECT RAISE(ABORT,'scoped_long_custody_no_reuse'); END;
--> statement-breakpoint
DROP TRIGGER scoped_audio_retirement_exact_version;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_exact_version BEFORE INSERT ON scoped_audio_retirements
WHEN NOT EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c
  ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
  JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
  WHERE v.hash=NEW.hash AND v.lesson_id=NEW.lesson_id AND v.object_key=NEW.object_key
    AND v.object_version=NEW.object_version AND v.byte_sha256=NEW.byte_sha256 AND v.bytes=NEW.bytes
    AND (NOT EXISTS(SELECT 1 FROM listening_original_voices lo WHERE lo.hash=v.hash)
      OR EXISTS(SELECT 1 FROM listening_original_voices lo JOIN scoped_long_audio_custody w ON w.hash=lo.hash
         WHERE lo.hash=v.hash AND lo.object_key=v.object_key AND lo.object_version=v.object_version
         AND lo.byte_sha256=v.byte_sha256 AND w.lesson_id=v.lesson_id AND w.original_key=v.object_key
         AND w.original_version=v.object_version AND w.archive_version IS NOT NULL AND w.confirmed_at IS NOT NULL)))
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_exact_version'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_long_custody_delete_gate BEFORE UPDATE OF original_delete_dispatched_at,archive_delete_dispatched_at,original_absent_at,archive_absent_at ON scoped_long_audio_custody
WHEN NOT EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.hash=OLD.hash AND r.lesson_id=OLD.lesson_id
 AND r.object_key=OLD.original_key AND r.object_version=OLD.original_version AND r.dispatched_at IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'scoped_long_custody_delete_gate'); END;
--> statement-breakpoint
-- Preserve old seal keys unless the exact new lease marked its lesson-scoped
-- audio. Marked ordinary and Goal voices both need exact managed receipts.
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
         (NOT ((coalesce(j.assignment_protocol,0)=1 AND coalesce(json_extract(j.context_snapshot,'$.goalFreshAudio'),0)=1) OR (coalesce(j.assignment_protocol,0)<>1 AND coalesce(json_extract(j.context_snapshot,'$.audioLessonKeys'),0)=1)) AND f.r2_key IN ('audio/'||f.hash||'.wav','audio/'||f.hash||'.aac','audio/'||f.hash||'.m4a'))
         OR (((j.assignment_protocol=1 AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1) OR (coalesce(j.assignment_protocol,0)<>1 AND json_extract(j.context_snapshot,'$.audioLessonKeys')=1)) AND
           EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
             WHERE v.hash=f.hash AND v.lesson_id=l.id AND v.origin_job_id=j.id AND v.object_key=f.r2_key AND v.bytes=f.bytes AND v.voice_role='f'))))
       OR NOT EXISTS(SELECT 1 FROM learning_lessons l LEFT JOIN ai_jobs j ON j.id=l.origin_job_id WHERE l.id=NEW.lesson_id AND (
         (NOT ((coalesce(j.assignment_protocol,0)=1 AND coalesce(json_extract(j.context_snapshot,'$.goalFreshAudio'),0)=1) OR (coalesce(j.assignment_protocol,0)<>1 AND coalesce(json_extract(j.context_snapshot,'$.audioLessonKeys'),0)=1)) AND m.r2_key IN ('audio/'||m.hash||'.wav','audio/'||m.hash||'.aac','audio/'||m.hash||'.m4a'))
         OR (((j.assignment_protocol=1 AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1) OR (coalesce(j.assignment_protocol,0)<>1 AND json_extract(j.context_snapshot,'$.audioLessonKeys')=1)) AND
           EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
             WHERE v.hash=m.hash AND v.lesson_id=l.id AND v.origin_job_id=j.id AND v.object_key=m.r2_key AND v.bytes=m.bytes AND v.voice_role='m'))))
       OR f.bytes<=0 OR m.bytes<=0 OR f.duration_ms<=0 OR m.duration_ms<=0
       OR max(f.duration_ms,m.duration_ms) IS NOT json_extract(i.payload,'$.audio.durationMs')
     ))
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
