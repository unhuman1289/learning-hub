-- Owner Speaking pilot: a one-time code e-mailed to the configured, verified Hub account replaces the password step-up.
-- One row per pilot profile. A new send replaces the previous code; a used, failed or expired code never opens a permit.
CREATE TABLE speaking_owner_codes (
  learner_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  -- Household session and browser nonce of the browser that asked for the code.
  binding_hash TEXT NOT NULL CHECK(length(binding_hash)=64),
  -- Keyed digest of the code; the code itself is never stored.
  code_digest TEXT NOT NULL CHECK(length(code_digest)=64),
  state TEXT NOT NULL CHECK(state IN ('sending','sent','used','failed')),
  attempts INTEGER NOT NULL CHECK(attempts>=0),
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  sends INTEGER NOT NULL CHECK(sends>=1),
  window_started_at INTEGER NOT NULL
);
