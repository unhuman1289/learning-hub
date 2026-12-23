-- Default-off groundwork. Existing versions remain readable. Only eligible
-- newly scoped audio may receive a tombstone; legacy/global keys never match.
CREATE TABLE scoped_audio_write_claims (
  hash text PRIMARY KEY NOT NULL CHECK(length(hash)=64 AND hash NOT GLOB '*[^0-9a-f]*'),
  lesson_id text NOT NULL CHECK(length(lesson_id)=24 AND substr(lesson_id,1,4)='les_' AND substr(lesson_id,5) NOT GLOB '*[^0-9a-f]*'),
  origin_job_id text NOT NULL,
  object_key text NOT NULL UNIQUE,
  claimed_at text NOT NULL,
  CHECK(object_key IN ('audio/'||lesson_id||'/'||hash||'.wav',
                       'audio/'||lesson_id||'/'||hash||'.aac',
                       'audio/'||lesson_id||'/'||hash||'.m4a'))
);
--> statement-breakpoint
CREATE TRIGGER scoped_audio_write_claim_unique_immutable BEFORE UPDATE ON scoped_audio_write_claims
BEGIN SELECT RAISE(ABORT,'scoped_audio_write_claim_unique_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_write_claim_no_reuse BEFORE DELETE ON scoped_audio_write_claims
BEGIN SELECT RAISE(ABORT,'scoped_audio_write_claim_no_reuse'); END;
--> statement-breakpoint
CREATE TABLE scoped_audio_retirements (
  hash text PRIMARY KEY NOT NULL REFERENCES scoped_audio_versions(hash),
  lesson_id text NOT NULL,
  object_key text NOT NULL UNIQUE,
  object_version text NOT NULL,
  byte_sha256 text NOT NULL,
  bytes integer NOT NULL CHECK(bytes>0),
  evidence_hash text NOT NULL CHECK(length(evidence_hash)=64 AND evidence_hash NOT GLOB '*[^0-9a-f]*'),
  policy text NOT NULL CHECK(policy='accepted-submission-168h'),
  last_accepted_at text NOT NULL,
  prepared_at text NOT NULL,
  dispatched_at text,
  removed_at text,
  CHECK(dispatched_at IS NULL OR dispatched_at>=prepared_at),
  CHECK(removed_at IS NULL OR dispatched_at IS NOT NULL AND removed_at>=dispatched_at)
);
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_exact_version BEFORE INSERT ON scoped_audio_retirements
WHEN NOT EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN scoped_audio_write_claims c
  ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
  JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
  WHERE v.hash=NEW.hash AND v.lesson_id=NEW.lesson_id AND v.object_key=NEW.object_key
    AND v.object_version=NEW.object_version AND v.byte_sha256=NEW.byte_sha256 AND v.bytes=NEW.bytes
    AND NOT EXISTS(SELECT 1 FROM listening_original_voices lo WHERE lo.hash=v.hash))
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_exact_version'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_sticky BEFORE UPDATE ON scoped_audio_retirements
WHEN NEW.hash IS NOT OLD.hash OR NEW.lesson_id IS NOT OLD.lesson_id OR NEW.object_key IS NOT OLD.object_key
  OR NEW.object_version IS NOT OLD.object_version OR NEW.byte_sha256 IS NOT OLD.byte_sha256 OR NEW.bytes IS NOT OLD.bytes
  OR NEW.evidence_hash IS NOT OLD.evidence_hash OR NEW.policy IS NOT OLD.policy
  OR NEW.last_accepted_at IS NOT OLD.last_accepted_at OR NEW.prepared_at IS NOT OLD.prepared_at
  OR OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at
  OR OLD.removed_at IS NOT NULL AND NEW.removed_at IS NOT OLD.removed_at
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_sticky'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_no_reuse BEFORE DELETE ON scoped_audio_retirements
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_no_reuse'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_no_new_owner BEFORE INSERT ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.lesson_id<>NEW.lesson_id
  AND (r.hash=NEW.audio_hash_f OR r.hash=NEW.audio_hash_m))
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_no_new_owner'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_retirement_no_relink BEFORE UPDATE OF audio_hash_f,audio_hash_m,lesson_id ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.lesson_id<>NEW.lesson_id
  AND (r.hash=NEW.audio_hash_f OR r.hash=NEW.audio_hash_m))
BEGIN SELECT RAISE(ABORT,'scoped_audio_retirement_no_relink'); END;
--> statement-breakpoint
-- A recovery image does not carry one-use provider reservations. For at
-- least an entire possible Berlin day (including the 25-hour DST day), do
-- not allow fresh Goal speech after restore; never restore uncertain leases.
CREATE TRIGGER goal_fresh_audio_after_recovery_hold BEFORE INSERT ON goal_fresh_audio_admissions
WHEN EXISTS(SELECT 1 FROM backup_events b WHERE b.created_by='system:fresh-goal-restore-fence'
  AND b.created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-26 hours'))
BEGIN SELECT RAISE(IGNORE); END;

--> statement-breakpoint
-- The atomic dispatch UPDATE also enters a durable per-lesson mutation
-- exclusion window. There is deliberately no time-based release: a lost
-- storage ACK cannot prove that the recording still exists. Other lessons
-- are unaffected. Once absence is confirmed, historical grading may resume.
CREATE INDEX scoped_audio_retirement_lesson ON scoped_audio_retirements(lesson_id,dispatched_at,removed_at);
--> statement-breakpoint
CREATE VIEW scoped_audio_retirement_inflight AS SELECT DISTINCT lesson_id FROM scoped_audio_retirements WHERE dispatched_at IS NOT NULL AND removed_at IS NULL;
--> statement-breakpoint
CREATE VIEW scoped_audio_expired_lesson AS SELECT DISTINCT lesson_id FROM scoped_audio_retirements WHERE dispatched_at IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER retirement_learning_lessons_insert_inflight
BEFORE INSERT ON learning_lessons
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_learning_lessons_update_inflight
BEFORE UPDATE ON learning_lessons
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.id OR f.lesson_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_learning_lessons_delete_inflight
BEFORE DELETE ON learning_lessons
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_items_insert_inflight
BEFORE INSERT ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_items_update_inflight
BEFORE UPDATE ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_items_delete_inflight
BEFORE DELETE ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_submissions_insert_inflight
BEFORE INSERT ON submissions
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_submissions_update_inflight
BEFORE UPDATE ON submissions
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_submissions_delete_inflight
BEFORE DELETE ON submissions
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_attempts_insert_inflight
BEFORE INSERT ON attempts
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_attempts_update_inflight
BEFORE UPDATE ON attempts
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_attempts_delete_inflight
BEFORE DELETE ON attempts
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_assessment_work_insert_inflight
BEFORE INSERT ON assessment_work
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_assessment_work_update_inflight
BEFORE UPDATE ON assessment_work
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_assessment_work_delete_inflight
BEFORE DELETE ON assessment_work
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_goal_assignments_insert_inflight
BEFORE INSERT ON goal_assignments
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_goal_assignments_update_inflight
BEFORE UPDATE ON goal_assignments
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_goal_assignments_delete_inflight
BEFORE DELETE ON goal_assignments
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_engine_seals_insert_inflight
BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_engine_seals_update_inflight
BEFORE UPDATE ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id OR f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_engine_seals_delete_inflight
BEFORE DELETE ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_grades_insert_inflight
BEFORE INSERT ON grades
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=NEW.attempt_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_grades_update_inflight
BEFORE UPDATE ON grades
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=OLD.attempt_id OR a.id=NEW.attempt_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_grades_delete_inflight
BEFORE DELETE ON grades
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=OLD.attempt_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_disputes_insert_inflight
BEFORE INSERT ON disputes
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=NEW.attempt_id OR a.id=(SELECT g.attempt_id FROM grades g WHERE g.id=NEW.grade_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_disputes_update_inflight
BEFORE UPDATE ON disputes
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=OLD.attempt_id OR a.id=(SELECT g.attempt_id FROM grades g WHERE g.id=OLD.grade_id) OR a.id=NEW.attempt_id OR a.id=(SELECT g.attempt_id FROM grades g WHERE g.id=NEW.grade_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_disputes_delete_inflight
BEFORE DELETE ON disputes
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN attempts a ON a.lesson_id=f.lesson_id WHERE a.id=OLD.attempt_id OR a.id=(SELECT g.attempt_id FROM grades g WHERE g.id=OLD.grade_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_ai_jobs_insert_inflight
BEFORE INSERT ON ai_jobs
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN submissions s ON s.lesson_id=f.lesson_id WHERE (NEW.kind='assess' AND s.id=NEW.ref_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_ai_jobs_update_inflight
BEFORE UPDATE ON ai_jobs
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN submissions s ON s.lesson_id=f.lesson_id WHERE (OLD.kind='assess' AND s.id=OLD.ref_id) OR (NEW.kind='assess' AND s.id=NEW.ref_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_ai_jobs_delete_inflight
BEFORE DELETE ON ai_jobs
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f JOIN submissions s ON s.lesson_id=f.lesson_id WHERE (OLD.kind='assess' AND s.id=OLD.ref_id))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_assets_insert_inflight
BEFORE INSERT ON audio_assets
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=NEW.hash OR r.object_key=NEW.r2_key))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_assets_update_inflight
BEFORE UPDATE ON audio_assets
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash OR r.object_key=OLD.r2_key OR r.hash=NEW.hash OR r.object_key=NEW.r2_key))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_assets_delete_inflight
BEFORE DELETE ON audio_assets
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash OR r.object_key=OLD.r2_key))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_asset_digests_insert_inflight
BEFORE INSERT ON audio_asset_digests
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=NEW.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_asset_digests_update_inflight
BEFORE UPDATE ON audio_asset_digests
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash OR r.hash=NEW.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_audio_asset_digests_delete_inflight
BEFORE DELETE ON audio_asset_digests
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_listening_original_voices_insert_inflight
BEFORE INSERT ON listening_original_voices
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=NEW.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_listening_original_voices_update_inflight
BEFORE UPDATE ON listening_original_voices
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash OR r.hash=NEW.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_listening_original_voices_delete_inflight
BEFORE DELETE ON listening_original_voices
WHEN EXISTS(SELECT 1 FROM scoped_audio_retirements r WHERE r.dispatched_at IS NOT NULL AND r.removed_at IS NULL AND (r.hash=OLD.hash))
BEGIN SELECT RAISE(ABORT,'audio_retirement_inflight'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_learning_lessons_update_expired
BEFORE UPDATE ON learning_lessons
WHEN NEW.completed_at IS NULL AND EXISTS(SELECT 1 FROM scoped_audio_expired_lesson f WHERE f.lesson_id=OLD.id OR f.lesson_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_expired'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_learning_lessons_insert_expired
BEFORE INSERT ON learning_lessons
WHEN EXISTS(SELECT 1 FROM scoped_audio_expired_lesson f WHERE f.lesson_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_expired'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_submissions_insert_expired
BEFORE INSERT ON submissions
WHEN EXISTS(SELECT 1 FROM scoped_audio_expired_lesson f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_expired'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_attempts_insert_expired
BEFORE INSERT ON attempts
WHEN EXISTS(SELECT 1 FROM scoped_audio_expired_lesson f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_expired'); END;
--> statement-breakpoint
CREATE TRIGGER retirement_lesson_items_insert_expired
BEFORE INSERT ON lesson_items
WHEN EXISTS(SELECT 1 FROM scoped_audio_expired_lesson f WHERE f.lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'audio_retirement_expired'); END;
