import { readCookie } from '../household.ts';
import { OWNER_STEP_UP_MS, type OwnerPilot } from './owner.ts';

/**
 * "Xác minh một lần cho mọi máy" for the owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 *
 * Enrollment (speaking_owner_enrollments) is the account-level record for the exact account, profile, notebook and
 * project, under a generation. A code is sent under the current generation and enrolls only while that generation is
 * still current, so a code from before a sign-out everywhere or an eligibility change cannot enroll. Enrollment alone
 * opens nothing.
 *
 * A sign-in (speaking_owner_devices) is this browser's personal session for that account. It is created only by a code
 * verified in this browser with "Ghi nhớ thiết bị này" ticked, holds a random token in an HttpOnly, SameSite=Strict
 * cookie (only a keyed digest is stored) and records the generation it was made under. It lets this browser renew the
 * short owner permit without another code; the household gate, the exact profile, eligibility, both consents and Start
 * are still checked as before. It is not a Better Auth session and is honoured nowhere else.
 *
 * There is no periodic re-verification and no count of browsers: a sign-in renews (server expiry and cookie) on every
 * use and ends after 180 days without use, on "Đăng xuất trên máy này", any profile switch in this browser,
 * "Đăng xuất trên mọi máy", or any change of e-mail, role, status or guardian link (migrations 0061 and 0062).
 * Ended or expired rows are deleted on the next sign-in; a deleted or ended sign-in never comes back.
 */
type Statement = { bind(...values: unknown[]): { first<T>(): Promise<T | null> } };
type Db = { prepare(sql: string): Statement };

export const OWNER_DEVICE_COOKIE = 'lh_speaking_device';
/** A sign-in ends after this long without use. Also the cookie lifetime, renewed on use (browsers cap cookies at 400 days). */
export const OWNER_DEVICE_IDLE_MS = 180 * 24 * 60 * 60 * 1000;
// /api/profiles must see the cookie to end the sign-in on a profile switch.
const devicePath = '/api';
const tokenShape = /^[a-f0-9]{64}$/;

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

async function tokenDigest(secret: string, token: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`speaking-owner-device:v1:${token}`)));
}

function deviceCookie(value: string, maxAgeSeconds: number, secure: boolean) {
  return `${OWNER_DEVICE_COOKIE}=${value}; Path=${devicePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
export const clearOwnerDevice = (secure: boolean) => deviceCookie('', 0, secure);

export async function issueProfileDevice(db:Db,secret:string|undefined,scope:{
  learner:string;account:string;project:string;generation:number;householdHash:string;selection:string;
  guard:{sql:string;params:unknown[]};
},secure:boolean,remember:boolean,now=Date.now()) {
  if (!secret || secret.length<32) return null;
  const token=hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const digest=await tokenDigest(secret,token);
  const lifetime=remember ? OWNER_DEVICE_IDLE_MS : OWNER_STEP_UP_MS;
  const {learner,account,project,generation,householdHash,selection,guard}=scope;
  const saved=await db.prepare(`INSERT INTO speaking_owner_devices
    (token_hash,learner_id,account_id,project_id,created_at,expires_at,profile_generation,household_hash,selection_digest)
    SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard.sql} RETURNING token_hash`)
    .bind(digest,learner,account,project,now,now+lifetime,generation,householdHash,selection,...guard.params).first();
  return saved ? deviceCookie(token,lifetime/1000,secure) : null;
}

export async function presentedDigest(cookies: string | null, secret: string | undefined) {
  const token = readCookie(cookies, OWNER_DEVICE_COOKIE);
  return secret && secret.length >= 32 && token && tokenShape.test(token) ? tokenDigest(secret, token) : null;
}

/** SQL true only while the exact pilot is enrolled at this generation. Bind: learner, account, subject, project, generation. */
const enrolledAt = `EXISTS(SELECT 1 FROM speaking_owner_enrollments e WHERE e.learner_id=? AND e.account_id=? AND e.subject_id=?
  AND e.project_id=? AND e.generation=? AND e.enrolled_at IS NOT NULL)`;
const enrolledParams = (pilot: OwnerPilot, generation: number) => [pilot.profile, pilot.account, pilot.subject, pilot.project, generation];

/** Permit guard: the exact pilot is still enrolled at this generation. */
export const enrollmentGuard = (pilot: OwnerPilot, generation: number) => ({ sql: enrolledAt, params: enrolledParams(pilot, generation) });
/** Permit guard: this browser's sign-in is still open under the current enrollment. */
export const signInGuard = (pilot: OwnerPilot, signIn: { digest: string; generation: number },now=Date.now()) => ({
  sourceDevice:signIn.digest,
  sql: `${enrolledAt} AND EXISTS(SELECT 1 FROM speaking_owner_devices d WHERE d.token_hash=? AND d.learner_id=? AND d.account_id=?
    AND d.project_id=? AND d.generation=? AND d.revoked_at IS NULL AND d.expires_at>?)`,
  params: [...enrolledParams(pilot, signIn.generation), signIn.digest, pilot.profile, pilot.account, pilot.project, signIn.generation,now],
});

/** The current enrollment generation for exactly this pilot, or null when it is not enrolled. */
export async function ownerEnrollment(db: Db, pilot: OwnerPilot) {
  const row = await db.prepare(`SELECT generation FROM speaking_owner_enrollments WHERE learner_id=? AND account_id=? AND subject_id=?
      AND project_id=? AND enrolled_at IS NOT NULL`).bind(pilot.profile, pilot.account, pilot.subject, pilot.project)
    .first<{ generation: number }>();
  return row?.generation ?? null;
}

const sameScope = 'account_id=? AND subject_id=? AND project_id=?';

/**
 * The current generation for exactly this pilot, creating the (not yet enrolled) record if needed. A record for a
 * different account, notebook or project moves to a new generation and is no longer enrolled.
 */
export async function ownerGeneration(db: Db, pilot: OwnerPilot, now = Date.now()) {
  const row = await db.prepare(`INSERT INTO speaking_owner_enrollments(learner_id,account_id,subject_id,project_id,generation,enrolled_at,updated_at)
      VALUES(?,?,?,?,1,NULL,?)
    ON CONFLICT(learner_id) DO UPDATE SET generation=generation+1, enrolled_at=NULL,
      account_id=excluded.account_id, subject_id=excluded.subject_id, project_id=excluded.project_id, updated_at=excluded.updated_at
    WHERE NOT (account_id=excluded.account_id AND subject_id=excluded.subject_id AND project_id=excluded.project_id)
    RETURNING generation`)
    .bind(pilot.profile, pilot.account, pilot.subject, pilot.project, now).first<{ generation: number }>();
  if (row) return row.generation;
  const current = await db.prepare(`SELECT generation FROM speaking_owner_enrollments WHERE learner_id=? AND ${sameScope}`)
    .bind(pilot.profile, pilot.account, pilot.subject, pilot.project).first<{ generation: number }>();
  if (!current) throw new Error('Owner enrollment not confirmed');
  return current.generation;
}

/**
 * Enrolls the exact pilot under the generation its consumed code was sent under, only while that generation is still
 * current. Returns false when a sign-out everywhere or an eligibility change landed in between.
 */
export async function enrollOwner(db: Db, pilot: OwnerPilot, generation: number, now = Date.now()) {
  return !!await db.prepare(`UPDATE speaking_owner_enrollments SET enrolled_at=COALESCE(enrolled_at,?), updated_at=?
      WHERE learner_id=? AND ${sameScope} AND generation=? RETURNING generation`)
    .bind(now, now, pilot.profile, pilot.account, pilot.subject, pilot.project, generation).first();
}

/**
 * Signs this browser in for the pilot under the given generation. Call only right after a code verified in this
 * browser. Any sign-in this browser already held is ended first, so a token is never reused. Written only while the
 * enrollment is still at that generation.
 */
export async function rememberOwnerDevice(db: Db, secret: string | undefined, pilot: OwnerPilot, cookies: string | null,
  secure: boolean, generation: number, now = Date.now()) {
  if (!secret || secret.length < 32) throw new Error('Owner device secret missing');
  await forgetOwnerDevice(db, cookies, secret, now);
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const digest = await tokenDigest(secret, token);
  // Bounded cleanup: only rows that can never open anything again (ended or past their idle expiry). Open sign-ins
  // are never ended to make room; each one needed its own e-mailed code, which is rate limited.
  await db.prepare('DELETE FROM speaking_owner_devices WHERE learner_id=? AND (expires_at<=? OR revoked_at IS NOT NULL) RETURNING token_hash')
    .bind(pilot.profile, now).first();
  const saved = await db.prepare(`INSERT INTO speaking_owner_devices(token_hash,learner_id,account_id,project_id,created_at,expires_at,generation)
    SELECT ?,?,?,?,?,?,? WHERE ${enrolledAt} RETURNING token_hash`)
    .bind(digest, pilot.profile, pilot.account, pilot.project, now, now + OWNER_DEVICE_IDLE_MS, generation, ...enrolledParams(pilot, generation))
    .first<{ token_hash: string }>();
  if (saved?.token_hash !== digest) return null;
  return deviceCookie(token, OWNER_DEVICE_IDLE_MS / 1000, secure);
}

/** The same token with a fresh lifetime, sent on every use so an active browser never reaches the cookie limit. */
export function renewedDeviceCookie(cookies: string | null, secure: boolean) {
  const token = readCookie(cookies, OWNER_DEVICE_COOKIE);
  return token && tokenShape.test(token) ? deviceCookie(token, OWNER_DEVICE_IDLE_MS / 1000, secure) : null;
}

const openSignIn = `token_hash=? AND learner_id=? AND account_id=? AND project_id=? AND revoked_at IS NULL AND expires_at>?
  AND generation IS NOT NULL AND ${enrolledAt.replace('e.generation=?', 'e.generation=speaking_owner_devices.generation')}`;
const openParams = (digest: string, pilot: OwnerPilot, now: number) =>
  [digest, pilot.profile, pilot.account, pilot.project, now, pilot.profile, pilot.account, pilot.subject, pilot.project];

/** When this browser is signed in for exactly this pilot under the current enrollment, the time the sign-in would end. */
export async function ownerDeviceUntil(db: Db, secret: string | undefined, pilot: OwnerPilot, learner: string,
  cookies: string | null, now = Date.now()) {
  if (learner !== pilot.profile) return null;
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return null;
  const row = await db.prepare(`SELECT expires_at FROM speaking_owner_devices WHERE ${openSignIn}`)
    .bind(...openParams(digest, pilot, now)).first<{ expires_at: number }>();
  return row?.expires_at ?? null;
}

/** Renews an open sign-in on use: 180 more days from now. Returns its generation, or null when it ended meanwhile. */
export async function touchOwnerDevice(db: Db, secret: string | undefined, pilot: OwnerPilot, cookies: string | null, now = Date.now()) {
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return null;
  const row = await db.prepare(`UPDATE speaking_owner_devices SET last_used_at=?, expires_at=?+? WHERE ${openSignIn}
      RETURNING generation, expires_at`)
    .bind(now, now, OWNER_DEVICE_IDLE_MS, ...openParams(digest, pilot, now)).first<{ generation: number; expires_at: number }>();
  return row ? { digest, generation: row.generation, until: row.expires_at } : null;
}

/** Ends whatever sign-in this browser holds, for any profile. Only ever removes access. */
export async function forgetOwnerDevice(db: Db, cookies: string | null, secret: string | undefined, now = Date.now()) {
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return false;
  return !!await db.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL RETURNING token_hash')
    .bind(now, digest).first();
}

/**
 * "Đăng xuất bài Nói trên mọi máy": ends the enrollment (new generation), every sign-in, every short permit and every
 * pending code of the pilot profile. The next use needs a new e-mailed code. Only ever removes access.
 */
export async function signOutOwnerEverywhere(db: Db, pilot: OwnerPilot, now = Date.now()) {
  await db.prepare(`UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL, updated_at=?
      WHERE learner_id=? RETURNING generation`).bind(now, pilot.profile).first();
  await db.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE (learner_id=? OR account_id=?) AND revoked_at IS NULL RETURNING token_hash')
    .bind(now, pilot.profile, pilot.account).first();
  await db.prepare('DELETE FROM speaking_owner_permits WHERE learner_id=? RETURNING learner_id').bind(pilot.profile).first();
  // Codes already sent are outdated by the new generation; end them too so no field stays open for them.
  await db.prepare("UPDATE speaking_owner_codes SET state='failed' WHERE learner_id=? AND state IN ('sending','sent') RETURNING learner_id")
    .bind(pilot.profile).first();
}
