-- Household attestation only: not verified age, enrollment, or a Speaking permission.
CREATE TABLE speaking_self_declarations (
  profile_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  action TEXT NOT NULL CHECK (action IN ('declare', 'withdraw')),
  notice_version TEXT NOT NULL,
  notice_hash TEXT NOT NULL,
  acted_at INTEGER NOT NULL,
  action_digest TEXT NOT NULL UNIQUE,
  PRIMARY KEY (profile_id, revision)
);

-- A short-lived form context per browser lineage; opaque digests only.
CREATE TABLE speaking_declaration_contexts (
  lineage_digest TEXT PRIMARY KEY NOT NULL,
  context_digest TEXT NOT NULL UNIQUE,
  profile_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX speaking_declaration_context_expiry ON speaking_declaration_contexts(expires_at);
