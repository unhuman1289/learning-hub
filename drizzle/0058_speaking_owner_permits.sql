-- An owner step-up is explicit, revocable and single-browser/single-permit.
CREATE TABLE speaking_owner_permits (
  learner_id TEXT PRIMARY KEY NOT NULL,
  permit_hash TEXT NOT NULL CHECK(length(permit_hash)=64),
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
-- Existing and household calls keep NULL; owner calls never fall back to household authorization.
ALTER TABLE speaking_calls ADD COLUMN owner_permit_hash TEXT CHECK(owner_permit_hash IS NULL OR length(owner_permit_hash)=64);
ALTER TABLE speaking_calls ADD COLUMN owner_project_id TEXT;
ALTER TABLE speaking_calls ADD COLUMN owner_key_hash TEXT CHECK(owner_key_hash IS NULL OR length(owner_key_hash)=64);
