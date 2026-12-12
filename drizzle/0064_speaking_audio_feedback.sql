-- Owner pilot: post-call trial pronunciation feedback (docs/ops/SPEAKING-AUDIO-FEEDBACK.md). Additive only.
--
-- A separate, append-only consent: a short excerpt of the learner's own microphone is sent to OpenAI after the call
-- only when the person chose it in Settings AND confirmed it after that call. A grant names the Speaking consent
-- revision it was given under, so any later Speaking revision (switched off, re-agreed, or ended by an account,
-- role or guardian change through the 0063 triggers) leaves the audio grant stale until it is given again.
CREATE TABLE speaking_audio_consents (
  learner_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  speaking_revision INTEGER NOT NULL CHECK(speaking_revision>=1),
  notice_version TEXT NOT NULL,
  notice_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant','withdraw')),
  acted_at INTEGER NOT NULL,
  PRIMARY KEY (learner_id, revision)
);

-- At most one request per call (the primary key), claimed before the provider is contacted and never retried.
-- Holds only the derived short feedback and counts: never audio, transcript text or a request/response body.
CREATE TABLE speaking_audio_feedback (
  call_id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','done','abstained','failed')),
  clip_ms INTEGER NOT NULL CHECK(clip_ms>0),
  outcome TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX speaking_audio_feedback_learner ON speaking_audio_feedback(learner_id, created_at);
