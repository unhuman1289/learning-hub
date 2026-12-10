-- Owner Speaking pilot: "Ghi nhớ thiết bị này" (docs/ops/SPEAKING-OWNER-PILOT.md).
-- One row per remembered browser, created only after the e-mailed one-time code was verified on that browser.
-- The browser holds a random token in an HttpOnly cookie; only a keyed digest is stored here. A grant only lets the
-- browser renew the short owner permit; it never opens a call by itself.
-- Revoked rows stay until they expire, and nothing ever clears revoked_at, so a revoked grant cannot come back.
CREATE TABLE speaking_owner_devices (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK(length(token_hash)=64),
  learner_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at>created_at),
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX speaking_owner_devices_learner ON speaking_owner_devices(learner_id, revoked_at, expires_at);

-- A change of e-mail, verification, role or status on the profile or the account ends every remembered browser.
CREATE TRIGGER speaking_owner_devices_user_changed AFTER UPDATE OF email, email_verified, role, status ON user
WHEN OLD.email IS NOT NEW.email OR OLD.email_verified IS NOT NEW.email_verified
  OR OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (learner_id=NEW.id OR account_id=NEW.id);
END;
CREATE TRIGGER speaking_owner_devices_user_deleted AFTER DELETE ON user
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (learner_id=OLD.id OR account_id=OLD.id);
END;
-- So does a change of adult/child role, or a guardian link (the pilot is for an adult without a guardian).
CREATE TRIGGER speaking_owner_devices_role_changed AFTER UPDATE OF role ON learner_settings
WHEN OLD.role IS NOT NEW.role
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (learner_id=NEW.user_id OR account_id=NEW.user_id);
END;
CREATE TRIGGER speaking_owner_devices_guardian_added AFTER INSERT ON guardians
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (learner_id=NEW.learner_id OR account_id=NEW.learner_id);
END;
CREATE TRIGGER speaking_owner_devices_guardian_changed AFTER UPDATE ON guardians
BEGIN
  UPDATE speaking_owner_devices SET revoked_at=CAST(unixepoch('subsecond')*1000 AS INTEGER)
  WHERE revoked_at IS NULL AND (learner_id=NEW.learner_id OR account_id=NEW.learner_id);
END;
