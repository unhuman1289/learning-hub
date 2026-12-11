-- Owner Speaking pilot: "Xác minh một lần cho mọi máy" (docs/ops/SPEAKING-OWNER-PILOT.md).
-- One verified e-mail code enrolls exactly the configured Hub account, adult profile, German notebook and OpenAI
-- project. Enrollment alone opens nothing: a browser still needs its own sign-in (speaking_owner_devices), created
-- only by a code verified in that browser, and every short permit still needs the household gate and the exact
-- profile. Each sign-in carries the enrollment generation it was made under; raising the generation ends them all.
CREATE TABLE speaking_owner_enrollments (
  learner_id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation>=1),
  -- NULL while not enrolled at this generation (never enrolled, signed out everywhere, or eligibility changed).
  enrolled_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX speaking_owner_enrollments_account ON speaking_owner_enrollments(account_id);
ALTER TABLE speaking_owner_devices ADD COLUMN generation INTEGER;
-- A code is sent under the generation current at Send and is consumed only while it is still current, so a code
-- e-mailed before "Đăng xuất trên mọi máy" or an eligibility change can never enroll again. Older codes have none.
ALTER TABLE speaking_owner_codes ADD COLUMN generation INTEGER;

-- The same events that end remembered browsers (migration 0061) also end the enrollment, so the next sign-in needs a
-- fresh code under a new generation. Nothing here ever re-enrolls.
CREATE TRIGGER speaking_owner_enrollment_user_changed AFTER UPDATE OF email, email_verified, role, status ON user
WHEN OLD.email IS NOT NEW.email OR OLD.email_verified IS NOT NEW.email_verified
  OR OLD.role IS NOT NEW.role OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL,
    updated_at=CAST(unixepoch('subsecond')*1000 AS INTEGER) WHERE learner_id=NEW.id OR account_id=NEW.id;
END;
CREATE TRIGGER speaking_owner_enrollment_user_deleted AFTER DELETE ON user
BEGIN
  UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL,
    updated_at=CAST(unixepoch('subsecond')*1000 AS INTEGER) WHERE learner_id=OLD.id OR account_id=OLD.id;
END;
CREATE TRIGGER speaking_owner_enrollment_role_changed AFTER UPDATE OF role ON learner_settings
WHEN OLD.role IS NOT NEW.role
BEGIN
  UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL,
    updated_at=CAST(unixepoch('subsecond')*1000 AS INTEGER) WHERE learner_id=NEW.user_id OR account_id=NEW.user_id;
END;
CREATE TRIGGER speaking_owner_enrollment_guardian_added AFTER INSERT ON guardians
BEGIN
  UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL,
    updated_at=CAST(unixepoch('subsecond')*1000 AS INTEGER) WHERE learner_id=NEW.learner_id OR account_id=NEW.learner_id;
END;
CREATE TRIGGER speaking_owner_enrollment_guardian_changed AFTER UPDATE ON guardians
BEGIN
  UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL,
    updated_at=CAST(unixepoch('subsecond')*1000 AS INTEGER) WHERE learner_id=NEW.learner_id OR account_id=NEW.learner_id;
END;
