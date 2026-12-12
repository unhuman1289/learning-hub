-- Profile-wide verification and consent. Legacy consent never authorizes automatic audio.
CREATE TABLE speaking_profile_verifications (
  learner_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>=1),
  verified_at INTEGER
);
CREATE INDEX speaking_profile_verification_account ON speaking_profile_verifications(account_id);

CREATE VIEW speaking_adult_accounts AS
  SELECT u.id,u.email,u.email_verified FROM user u JOIN learner_settings s ON s.user_id=u.id AND s.role='adult'
  WHERE u.status='active' AND u.role IN ('admin','learner')
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=u.id);

-- Legacy email accounts were not required to have learner settings. A missing row is allowed
-- for the mailbox account, but an explicit non-adult role or guardian still blocks the upgrade.
CREATE VIEW speaking_verified_accounts AS
  SELECT u.id,u.email FROM user u WHERE u.status='active' AND u.role IN ('admin','learner')
    AND u.email_verified=1 AND u.email LIKE '_%@_%' AND u.email NOT LIKE '%@local.invalid'
    AND NOT EXISTS(SELECT 1 FROM learner_settings s WHERE s.user_id=u.id AND s.role<>'adult')
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=u.id);

INSERT OR IGNORE INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at)
SELECT e.learner_id,e.account_id,e.generation,e.enrolled_at
FROM speaking_owner_enrollments e JOIN speaking_adult_accounts p ON p.id=e.learner_id
JOIN speaking_verified_accounts a ON a.id=e.account_id
WHERE e.enrolled_at IS NOT NULL;

CREATE TABLE speaking_profile_consents (
  learner_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  notice_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant','withdraw')),
  acted_at INTEGER NOT NULL,
  revoke_verification INTEGER NOT NULL DEFAULT 0 CHECK(revoke_verification IN (0,1)),
  PRIMARY KEY (learner_id,revision)
);
ALTER TABLE speaking_calls ADD COLUMN profile_revision INTEGER;
ALTER TABLE speaking_calls ADD COLUMN profile_session_until INTEGER;
ALTER TABLE speaking_calls ADD COLUMN profile_audio INTEGER;
ALTER TABLE speaking_calls ADD COLUMN profile_proof TEXT;
ALTER TABLE speaking_declaration_contexts ADD COLUMN selected_until INTEGER;
ALTER TABLE speaking_owner_devices ADD COLUMN profile_generation INTEGER;
ALTER TABLE speaking_owner_devices ADD COLUMN household_hash TEXT;
ALTER TABLE speaking_owner_devices ADD COLUMN selection_digest TEXT;
ALTER TABLE speaking_owner_permits ADD COLUMN source_device_hash TEXT;
CREATE INDEX speaking_profile_device_selection ON speaking_owner_devices(selection_digest) WHERE revoked_at IS NULL;

-- A response can set its cookie after the browser switched profiles. Invalidate the issuing
-- selection in D1 even when that browser did not yet have the device token to send back.
CREATE TRIGGER speaking_profile_device_selection_removed AFTER DELETE ON speaking_declaration_contexts
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
    WHERE selection_digest=OLD.context_digest AND revoked_at IS NULL;
END;
CREATE TRIGGER speaking_profile_device_selection_replaced AFTER UPDATE OF context_digest ON speaking_declaration_contexts
WHEN NEW.context_digest IS NOT OLD.context_digest
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
    WHERE selection_digest=OLD.context_digest AND revoked_at IS NULL;
END;
ALTER TABLE speaking_calls ADD COLUMN profile_session_revoked_at INTEGER;

-- Invalidation is irreversible for this generation, including a change back to the previous value.
CREATE TRIGGER speaking_profile_user_changed AFTER UPDATE OF email,email_verified,role,status ON user
WHEN OLD.email IS NOT NEW.email OR OLD.email_verified IS NOT NEW.email_verified
  OR OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=NEW.id OR account_id=NEW.id;
END;
CREATE TRIGGER speaking_profile_user_deleted AFTER DELETE ON user
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=OLD.id OR account_id=OLD.id;
END;
CREATE TRIGGER speaking_profile_role_changed AFTER UPDATE OF role ON learner_settings WHEN OLD.role IS NOT NEW.role
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=NEW.user_id OR account_id=NEW.user_id;
END;
CREATE TRIGGER speaking_profile_ineligible_settings_added AFTER INSERT ON learner_settings WHEN NEW.role<>'adult'
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=NEW.user_id OR account_id=NEW.user_id;
END;
CREATE TRIGGER speaking_profile_settings_deleted AFTER DELETE ON learner_settings
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=OLD.user_id OR account_id=OLD.user_id;
END;
CREATE TRIGGER speaking_profile_guardian_added AFTER INSERT ON guardians
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=NEW.learner_id OR account_id=NEW.learner_id;
END;
CREATE TRIGGER speaking_profile_guardian_changed AFTER UPDATE OF learner_id ON guardians WHEN OLD.learner_id IS NOT NEW.learner_id
BEGIN
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL WHERE learner_id=NEW.learner_id OR account_id=NEW.learner_id;
END;
ALTER TABLE speaking_owner_codes ADD COLUMN profile_code INTEGER;
CREATE TRIGGER speaking_profile_code_used AFTER UPDATE OF state ON speaking_owner_codes
WHEN OLD.state='sent' AND NEW.state='used' AND OLD.profile_code=1 AND NEW.profile_code=2
BEGIN
  UPDATE speaking_profile_verifications SET verified_at=coalesce(verified_at,CAST(unixepoch('subsecond')*1000 AS INTEGER))
  WHERE learner_id=NEW.learner_id AND account_id=NEW.account_id AND generation=NEW.generation;
END;


-- Withdrawal is one atomic append, including the limited permissions a rollback could still see.
CREATE TRIGGER speaking_profile_consent_withdrawn AFTER INSERT ON speaking_profile_consents
WHEN NEW.action='withdraw'
BEGIN
  INSERT INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
  SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,'withdraw','person',NEW.acted_at
  FROM speaking_owner_consents c WHERE c.learner_id=NEW.learner_id AND c.action='grant'
    AND c.revision=(SELECT max(revision) FROM speaking_owner_consents WHERE learner_id=c.learner_id);
  UPDATE speaking_owner_codes SET state='failed' WHERE learner_id=NEW.learner_id AND state IN ('sending','sent');
  UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL
    WHERE learner_id=NEW.learner_id AND NEW.revoke_verification=1;
  UPDATE speaking_owner_enrollments SET generation=generation+1,enrolled_at=NULL,updated_at=NEW.acted_at
    WHERE learner_id=NEW.learner_id AND NEW.revoke_verification=1;
  DELETE FROM speaking_owner_permits WHERE learner_id=NEW.learner_id AND NEW.revoke_verification=1;
  UPDATE speaking_owner_devices SET revoked_at=NEW.acted_at
    WHERE learner_id=NEW.learner_id AND revoked_at IS NULL AND NEW.revoke_verification=1;
END;
