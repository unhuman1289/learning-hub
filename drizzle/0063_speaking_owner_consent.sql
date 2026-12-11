-- Owner Speaking pilot: consent chosen once in Hồ sơ → Cài đặt cá nhân → Bài Nói instead of two boxes before every
-- call (docs/ops/SPEAKING-OWNER-PILOT.md). Append-only: every grant or withdrawal is a new revision, so the history
-- shows what was agreed, to which notice text, and when it ended. A grant is current only while it is the latest
-- revision for the profile and still names the exact account, notebook, OpenAI project, purpose and notice
-- (version and hash of the text shown). A changed notice therefore needs a new, explicit grant.
CREATE TABLE speaking_owner_consents (
  learner_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  account_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  purpose TEXT NOT NULL,
  notice_version TEXT NOT NULL,
  notice_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant','withdraw')),
  -- 'person' (chosen in Settings) or 'eligibility' (an account, role or guardian change ended it; see triggers).
  reason TEXT NOT NULL CHECK(reason IN ('person','eligibility')),
  acted_at INTEGER NOT NULL,
  PRIMARY KEY (learner_id, revision)
);
CREATE INDEX speaking_owner_consents_account ON speaking_owner_consents(account_id);

-- The events that end every Speaking sign-in (migrations 0061/0062) also end a current grant. Nothing re-grants.
CREATE TRIGGER speaking_owner_consent_user_changed AFTER UPDATE OF email, email_verified, role, status ON user
WHEN OLD.email IS NOT NEW.email OR OLD.email_verified IS NOT NEW.email_verified
  OR OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
  INSERT OR IGNORE INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,
    'withdraw','eligibility',CAST(unixepoch('subsecond')*1000 AS INTEGER)
  FROM speaking_owner_consents c WHERE (c.learner_id=NEW.id OR c.account_id=NEW.id) AND c.action='grant'
    AND c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id);
END;
CREATE TRIGGER speaking_owner_consent_user_deleted AFTER DELETE ON user
BEGIN
  INSERT OR IGNORE INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,
    'withdraw','eligibility',CAST(unixepoch('subsecond')*1000 AS INTEGER)
  FROM speaking_owner_consents c WHERE (c.learner_id=OLD.id OR c.account_id=OLD.id) AND c.action='grant'
    AND c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id);
END;
CREATE TRIGGER speaking_owner_consent_role_changed AFTER UPDATE OF role ON learner_settings
WHEN OLD.role IS NOT NEW.role
BEGIN
  INSERT OR IGNORE INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,
    'withdraw','eligibility',CAST(unixepoch('subsecond')*1000 AS INTEGER)
  FROM speaking_owner_consents c WHERE (c.learner_id=NEW.user_id OR c.account_id=NEW.user_id) AND c.action='grant'
    AND c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id);
END;
CREATE TRIGGER speaking_owner_consent_guardian_added AFTER INSERT ON guardians
BEGIN
  INSERT OR IGNORE INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,
    'withdraw','eligibility',CAST(unixepoch('subsecond')*1000 AS INTEGER)
  FROM speaking_owner_consents c WHERE (c.learner_id=NEW.learner_id OR c.account_id=NEW.learner_id) AND c.action='grant'
    AND c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id);
END;
CREATE TRIGGER speaking_owner_consent_guardian_changed AFTER UPDATE ON guardians
BEGIN
  INSERT OR IGNORE INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,
    'withdraw','eligibility',CAST(unixepoch('subsecond')*1000 AS INTEGER)
  FROM speaking_owner_consents c WHERE (c.learner_id=NEW.learner_id OR c.account_id=NEW.learner_id) AND c.action='grant'
    AND c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id);
END;

-- The participation evidence of a closed call (booleans and a count; never transcript text or audio), written by the
-- room when it confirms the close, so the result can still be shown after leaving the page or a timeout. Cleared
-- once the result is saved.
ALTER TABLE speaking_calls ADD COLUMN evidence TEXT;
-- Descriptive delivery measures computed in the learner's browser from the microphone signal during the call
-- (speaking time, pauses, pitch movement). Aggregate numbers only; NULL for every earlier result.
ALTER TABLE speaking_history ADD COLUMN delivery TEXT;
