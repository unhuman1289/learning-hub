-- Immutable in-DB witnesses for future lesson-scoped audio. The store is
-- unchanged. No existing keys are adopted; nothing is deleted or re-written.
CREATE TABLE scoped_audio_versions (
  hash text PRIMARY KEY NOT NULL REFERENCES audio_assets(hash),
  lesson_id text NOT NULL CHECK (length(lesson_id)=24 AND substr(lesson_id,1,4)='les_' AND substr(lesson_id,5) NOT GLOB '*[^0-9a-f]*'),
  object_key text NOT NULL UNIQUE,
  object_version text NOT NULL CHECK (length(object_version)>0),
  byte_sha256 text NOT NULL CHECK (length(byte_sha256)=64 AND byte_sha256 NOT GLOB '*[^0-9a-f]*'),
  bytes integer NOT NULL CHECK (bytes>0),
  voice_role text NOT NULL CHECK (voice_role IN ('f','m')),
  origin_job_id text NOT NULL CHECK (length(origin_job_id)>0),
  CHECK (object_key IN ('audio/'||lesson_id||'/'||hash||'.wav',
                        'audio/'||lesson_id||'/'||hash||'.aac',
                        'audio/'||lesson_id||'/'||hash||'.m4a'))
);
--> statement-breakpoint
CREATE TRIGGER scoped_audio_version_immutable BEFORE UPDATE ON scoped_audio_versions
BEGIN SELECT RAISE(ABORT,'scoped_audio_version_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER scoped_audio_version_link BEFORE INSERT ON scoped_audio_versions
WHEN NOT EXISTS(SELECT 1 FROM audio_assets a JOIN audio_asset_digests d ON d.hash=a.hash
  WHERE a.hash=NEW.hash AND a.r2_key=NEW.object_key AND a.bytes=NEW.bytes
    AND a.created_job_id=NEW.origin_job_id AND d.byte_sha256=NEW.byte_sha256)
BEGIN SELECT RAISE(ABORT,'scoped_audio_version_link'); END;

--> statement-breakpoint
-- Default-off precondition. Only a native Worker may freeze goalFreshAudio
-- on a reviewed lease. This migration alone neither creates a job nor sends
-- speech. Ordinary and unmarked Goal speech guards remain in force.
CREATE TABLE goal_fresh_audio_admissions (
  job_id text PRIMARY KEY NOT NULL REFERENCES ai_jobs(id),
  learner_id text NOT NULL,
  subject_id text NOT NULL,
  lesson_id text NOT NULL UNIQUE CHECK(length(lesson_id)=24 AND substr(lesson_id,1,4)='les_' AND substr(lesson_id,5) NOT GLOB '*[^0-9a-f]*'),
  day text NOT NULL CHECK(date(day) IS NOT NULL AND day=date(day)),
  context_hash text NOT NULL,
  lease_hash text NOT NULL,
  script_hash text NOT NULL CHECK(length(script_hash)=64 AND script_hash NOT GLOB '*[^0-9a-f]*'),
  speech_before integer NOT NULL CHECK(speech_before>=0),
  speech_limit integer NOT NULL CHECK(speech_limit>=speech_before+8),
  reserved_at text NOT NULL
);
--> statement-breakpoint
CREATE INDEX goal_fresh_audio_by_book ON goal_fresh_audio_admissions(learner_id,subject_id,day);
--> statement-breakpoint
CREATE TABLE goal_fresh_audio_attempts (
  job_id text NOT NULL REFERENCES goal_fresh_audio_admissions(job_id),
  ordinal integer NOT NULL CHECK(ordinal>=0 AND ordinal<8),
  PRIMARY KEY(job_id,ordinal)
);
--> statement-breakpoint
CREATE TRIGGER goal_fresh_audio_admission_gate BEFORE INSERT ON goal_fresh_audio_admissions
WHEN (SELECT count(*) FROM goal_fresh_audio_admissions a WHERE a.learner_id=NEW.learner_id AND a.subject_id=NEW.subject_id AND a.day=NEW.day)>=3
  OR NOT EXISTS(
    SELECT 1 FROM ai_jobs j JOIN subjects s ON s.id=j.subject_id AND s.learner_id=j.learner_id
    JOIN user u ON u.id=s.learner_id
    LEFT JOIN learner_settings ls ON ls.user_id=s.learner_id
    LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
    WHERE j.id=NEW.job_id AND j.learner_id=NEW.learner_id AND j.subject_id=NEW.subject_id
      AND j.kind='plan' AND j.assignment_protocol=1 AND j.language_plan=0 AND j.purpose IN ('daily','request')
      AND j.dedupe_key IS NOT NULL AND substr(j.dedupe_key,-3)<>':r1'
      AND j.status='leased' AND j.lease_client_id='openai-staging' AND j.apply_token IS NULL
      AND j.context_hash=NEW.context_hash AND j.lease_token_sha256=NEW.lease_hash AND j.speech_calls=NEW.speech_before
      AND j.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND j.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND json_extract(j.context_snapshot,'$.goalFreshAudio')=1
      AND json_extract(j.context_snapshot,'$.goalAssignment.listen.entryDigest')=NEW.script_hash
      AND json_extract(j.context_snapshot,'$.goalAssignment.listen.basis.subjectRevision')=s.revision
      AND s.status='active' AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore'
      AND s.source_scope_review_pending=0
      AND coalesce((SELECT json_extract(r.metadata,'$.sourceScope') FROM learner_requests r
        WHERE j.purpose='request' AND r.id=j.ref_id AND r.learner_id=j.learner_id AND r.subject_id=s.id
          AND r.kind IN ('extra_practice','explore')),s.source_scope,'supplemental')='supplemental'
      AND coalesce(c.tts_enabled,1)=1
      AND u.status='active' AND ls.role='adult' AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)
      AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id)
      AND (j.purpose='daily' OR EXISTS(SELECT 1 FROM learner_requests r WHERE r.id=j.ref_id AND r.job_id=j.id
        AND r.learner_id=j.learner_id AND r.subject_id=j.subject_id AND r.kind='extra_practice' AND r.status IN ('queued','in_job')))
  )
BEGIN SELECT RAISE(IGNORE); END;
--> statement-breakpoint
DROP TRIGGER reserve_goal_assignment_no_speech;
--> statement-breakpoint
CREATE TRIGGER reserve_goal_assignment_no_speech
BEFORE UPDATE OF speech_calls ON ai_jobs
WHEN OLD.assignment_protocol=1 AND NEW.speech_calls>OLD.speech_calls AND NOT EXISTS (
  SELECT 1 FROM goal_fresh_audio_admissions a WHERE a.job_id=OLD.id
    AND a.learner_id=OLD.learner_id AND a.subject_id=OLD.subject_id
    AND a.context_hash=OLD.context_hash AND a.lease_hash=OLD.lease_token_sha256
    AND json_extract(OLD.context_snapshot,'$.goalFreshAudio')=1
    AND OLD.speech_calls=a.speech_before AND NEW.speech_calls=a.speech_before+8
    AND NEW.speech_calls<=a.speech_limit
)
BEGIN SELECT RAISE(IGNORE); END;
--> statement-breakpoint
CREATE TRIGGER goal_fresh_audio_charge AFTER INSERT ON goal_fresh_audio_admissions
BEGIN
  UPDATE ai_jobs SET speech_calls=speech_calls+8 WHERE id=NEW.job_id AND speech_calls=NEW.speech_before;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'goal_fresh_audio_charge') END;
END;
--> statement-breakpoint
CREATE TRIGGER goal_fresh_audio_admission_immutable BEFORE UPDATE ON goal_fresh_audio_admissions
BEGIN SELECT RAISE(ABORT,'goal_fresh_audio_admission_immutable'); END;
--> statement-breakpoint
CREATE TRIGGER goal_fresh_audio_attempt_immutable BEFORE UPDATE ON goal_fresh_audio_attempts
BEGIN SELECT RAISE(ABORT,'goal_fresh_audio_attempt_immutable'); END;
