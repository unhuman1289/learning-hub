import type { OwnerPilot } from './owner.ts';
import { OWNER_CONSENT_PURPOSE, OWNER_CONSENT_VERSION, ownerConsentHash } from './owner-consent-notice.ts';

/**
 * Persisted consent for the owner Speaking pilot (migration 0063, docs/ops/SPEAKING-OWNER-PILOT.md).
 * The person grants it in Settings with a current permit of their own browser (a personal sign-in or an e-mailed
 * code, never the profile choice alone); anyone on the profile may withdraw it. Every call admission, provider
 * session, reconnect and the room's periodic check read it again, so a withdrawal ends an open call too.
 */
type Statement = { bind(...values: unknown[]): { first<T>(): Promise<T | null> } };
type Db = { prepare(sql: string): Statement };

const latest = `c.revision=(SELECT max(x.revision) FROM speaking_owner_consents x WHERE x.learner_id=c.learner_id)`;

/** SQL true only while the latest revision is a grant for this exact pilot, purpose and notice. */
export async function consentGuard(pilot: OwnerPilot) {
  return {
    sql: `EXISTS(SELECT 1 FROM speaking_owner_consents c WHERE c.learner_id=? AND ${latest} AND c.action='grant'
      AND c.account_id=? AND c.subject_id=? AND c.project_id=? AND c.purpose=? AND c.notice_version=? AND c.notice_hash=?)`,
    params: [pilot.profile, pilot.account, pilot.subject, pilot.project, OWNER_CONSENT_PURPOSE, OWNER_CONSENT_VERSION, await ownerConsentHash()],
  };
}

export async function ownerConsentCurrent(db: Db, pilot: OwnerPilot) {
  const guard = await consentGuard(pilot);
  return !!await db.prepare(`SELECT 1 AS ok WHERE ${guard.sql}`).bind(...guard.params).first();
}

export type OwnerConsentState = {
  /** The current notice is agreed for this exact account, profile, notebook and project. */
  granted: boolean;
  grantedAt: number | null;
  /** An earlier grant exists but names another notice or scope: the person must read and agree again. */
  changed: boolean;
  /** Why the latest grant ended when it was not the person's choice. */
  endedBy: 'eligibility' | null;
};

export async function ownerConsentState(db: Db, pilot: OwnerPilot): Promise<OwnerConsentState> {
  const row = await db.prepare(`SELECT c.action,c.reason,c.acted_at AS actedAt,c.account_id AS account,c.subject_id AS subject,
      c.project_id AS project,c.purpose,c.notice_version AS version,c.notice_hash AS hash
    FROM speaking_owner_consents c WHERE c.learner_id=? AND ${latest}`).bind(pilot.profile)
    .first<{ action: string; reason: string; actedAt: number; account: string; subject: string; project: string; purpose: string; version: string; hash: string }>();
  if (!row) return { granted: false, grantedAt: null, changed: false, endedBy: null };
  const exact = row.account === pilot.account && row.subject === pilot.subject && row.project === pilot.project &&
    row.purpose === OWNER_CONSENT_PURPOSE && row.version === OWNER_CONSENT_VERSION && row.hash === await ownerConsentHash();
  if (row.action === 'grant') return exact ? { granted: true, grantedAt: row.actedAt, changed: false, endedBy: null }
    : { granted: false, grantedAt: null, changed: true, endedBy: null };
  return { granted: false, grantedAt: null, changed: false, endedBy: row.reason === 'eligibility' ? 'eligibility' : null };
}

/**
 * Appends a grant in one statement, only while this browser's permit is still active and the notice the page showed
 * is the current one. Repeating it while already granted changes nothing. Returns whether the grant is now current.
 */
export async function grantOwnerConsent(db: Db, pilot: OwnerPilot, permitHash: string, shownHash: string, now = Date.now()) {
  const hash = await ownerConsentHash();
  if (shownHash !== hash) return false;
  const guard = await consentGuard(pilot);
  await db.prepare(`INSERT OR IGNORE INTO speaking_owner_consents
      (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
    SELECT ?,COALESCE((SELECT max(revision) FROM speaking_owner_consents WHERE learner_id=?),0)+1,?,?,?,?,?,?,'grant','person',?
    WHERE EXISTS(SELECT 1 FROM speaking_owner_permits WHERE learner_id=? AND permit_hash=? AND account_id=? AND project_id=? AND expires_at>?)
      AND NOT ${guard.sql} RETURNING revision`)
    .bind(pilot.profile, pilot.profile, pilot.account, pilot.subject, pilot.project, OWNER_CONSENT_PURPOSE, OWNER_CONSENT_VERSION, hash, now,
      pilot.profile, permitHash, pilot.account, pilot.project, now, ...guard.params).first();
  return ownerConsentCurrent(db, pilot);
}

/** Appends a withdrawal of the latest grant (any scope). Repeating it changes nothing. */
export async function withdrawOwnerConsent(db: Db, pilot: OwnerPilot, now = Date.now()) {
  await db.prepare(`INSERT OR IGNORE INTO speaking_owner_consents
      (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
    SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,'withdraw','person',?
    FROM speaking_owner_consents c WHERE c.learner_id=? AND ${latest} AND c.action='grant' RETURNING revision`)
    .bind(now, pilot.profile).first();
  return !await ownerConsentCurrent(db, pilot);
}
