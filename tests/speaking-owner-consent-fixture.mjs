// Synthetic persisted consent for owner-pilot tests whose subject is not consent itself (see
// tests/speaking-owner-consent.test.mjs for the Settings route that writes it).
import {OWNER_CONSENT_PURPOSE,OWNER_CONSENT_VERSION,ownerConsentHash} from '../lib/speaking/owner-consent-notice.ts';

export async function grantConsentRow(db,{profile,account,subject,project},at=1) {
  const revision=(db.sqlite.prepare('SELECT max(revision) AS r FROM speaking_owner_consents WHERE learner_id=?').get(profile).r ?? 0)+1;
  db.sqlite.prepare(`INSERT INTO speaking_owner_consents
    (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
    VALUES(?,?,?,?,?,?,?,?,'grant','person',?)`)
    .run(profile,revision,account,subject,project,OWNER_CONSENT_PURPOSE,OWNER_CONSENT_VERSION,await ownerConsentHash(),at);
}
