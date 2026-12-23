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
