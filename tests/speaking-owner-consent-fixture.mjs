// Synthetic persisted consent for owner-pilot tests whose subject is not consent itself (see
// tests/speaking-owner-consent.test.mjs for the Settings route that writes it).
import {profileNoticeHash} from '../lib/speaking/profile-notice.ts';
import {OWNER_CONSENT_PURPOSE,OWNER_CONSENT_VERSION,ownerConsentHash} from '../lib/speaking/owner-consent-notice.ts';

export function verifiedLegacyEnrollment(db,{profile,account,subject,project},at=1) {
  db.sqlite.prepare(`INSERT OR IGNORE INTO speaking_owner_enrollments
    (learner_id,account_id,subject_id,project_id,generation,enrolled_at,updated_at) VALUES(?,?,?,?,1,?,?)`)
    .run(profile,account,subject,project,at,at);
}

export async function grantConsentRow(db,{profile,account,subject,project},at=1) {
  verifiedLegacyEnrollment(db,{profile,account,subject,project},at);
  const revision=(db.sqlite.prepare('SELECT max(revision) AS r FROM speaking_owner_consents WHERE learner_id=?').get(profile).r ?? 0)+1;
  db.sqlite.prepare(`INSERT INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
    VALUES(?,?,?,?,?,?,?,?,'grant','person',?)`)
    .run(profile,revision,account,subject,project,OWNER_CONSENT_PURPOSE,OWNER_CONSENT_VERSION,await ownerConsentHash(),at);
}

export function verifiedLegacyPermit(db,{profile,account,project},permit,until) {
  db.sqlite.prepare(`INSERT INTO speaking_owner_permits(learner_id,permit_hash,account_id,project_id,expires_at) VALUES(?,?,?,?,?)`)
    .run(profile,permit,account,project,until);
}


const plannerProject='proj_SyntheticPlanner01';
const shownProfileNotice=await profileNoticeHash();
export const verifiedSpeakingPlanner={
  HOUSEHOLD_GATE:'access',PROFILE_COOKIE_SECRET:'s'.repeat(40),
  OPENAI_ENABLED:'true',OPENAI_API_KEY:'synthetic-fixture',SPEAKING_ROOM:{},
  SPEAKING_OWNER_PILOT:'true',SPEAKING_OWNER_OPENAI_PROJECT:plannerProject,
  SPEAKING_OWNER_RETENTION:'openai-standard-30d',SPEAKING_OWNER_PER_DAY:'2',
};

/** Planner tests need the durable consent, not a browser or transport. */
export function grantVerifiedPlannerSpeaking(db,learner) {
  db.sqlite.prepare('UPDATE user SET email_verified=1 WHERE id=?').run(learner);
  db.sqlite.prepare("INSERT OR IGNORE INTO learner_settings (user_id,daily_target_minutes,updated,role) VALUES(?,45,'t','adult')").run(learner);
  db.sqlite.prepare('INSERT INTO speaking_profile_verifications (learner_id,account_id,verified_at) VALUES(?,?,1)').run(learner,learner);
  db.sqlite.prepare(`INSERT INTO speaking_profile_consents
    (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at) VALUES(?,1,?,1,?,?,'grant',1)`)
    .run(learner,learner,plannerProject,shownProfileNotice);
}
