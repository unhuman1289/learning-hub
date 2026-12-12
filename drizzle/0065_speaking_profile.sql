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

INSERT OR IGNORE INTO speaking_profile_verifications(learner_id,account_id,generation,verified_at)
SELECT e.learner_id,e.account_id,e.generation,e.enrolled_at
FROM speaking_owner_enrollments e JOIN speaking_adult_accounts p ON p.id=e.learner_id
JOIN speaking_adult_accounts a ON a.id=e.account_id AND a.email_verified=1
  AND a.email LIKE '_%@_%' AND a.email NOT LIKE '%@local.invalid';

CREATE TABLE speaking_profile_consents (
  learner_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>=1),
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  project_id TEXT NOT NULL,
  notice_hash TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('grant','withdraw')),
  acted_at INTEGER NOT NULL,
  PRIMARY KEY (learner_id,revision)
);
ALTER TABLE speaking_calls ADD COLUMN profile_revision INTEGER;
ALTER TABLE speaking_calls ADD COLUMN profile_session_until INTEGER;
ALTER TABLE speaking_calls ADD COLUMN profile_audio INTEGER;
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
WHEN OLD.state='sent' AND NEW.state='used' AND NEW.profile_code=1
BEGIN
  UPDATE speaking_profile_verifications SET verified_at=coalesce(verified_at,CAST(unixepoch('subsecond')*1000 AS INTEGER))
  WHERE learner_id=NEW.learner_id AND account_id=NEW.account_id AND generation=NEW.generation;
END;
