import { readCookie } from '../household.ts';
import type { OwnerPilot } from './owner.ts';

/**
 * "Xác minh một lần cho mọi máy" for the owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 *
 * Enrollment (speaking_owner_enrollments) is the account-level record: the first e-mailed code verified for the exact
 * account, profile, notebook and project enrolls it under a generation. Enrollment alone opens nothing.
 *
 * A sign-in (speaking_owner_devices) is this browser's personal session for that account. It is created only by a code
 * verified in this browser with "Đây là máy riêng" ticked, holds a random token in an HttpOnly, SameSite=Strict cookie
 * (only a keyed digest is stored) and records the generation it was made under. It lets this browser renew the short
 * owner permit without another code; the household gate, the exact profile, eligibility, both consents and Start are
 * still checked as before. It is not a Better Auth session and is honoured nowhere else.
 *
 * There is no fixed re-verification: a sign-in renews on use, ends after 180 days without use or 400 days after it was
 * made (the longest a browser keeps a cookie), on "Đăng xuất trên máy này", any profile switch in this browser,
 * "Đăng xuất trên mọi máy", or any change of e-mail, role, status or guardian link (migrations 0061 and 0062).
 * Ended sign-ins never come back.
 */
type Statement = { bind(...values: unknown[]): { first<T>(): Promise<T | null> } };
type Db = { prepare(sql: string): Statement };

export const OWNER_DEVICE_COOKIE = 'lh_speaking_device';
export const OWNER_DEVICE_IDLE_MS = 180 * 24 * 60 * 60 * 1000;
export const OWNER_DEVICE_MAX_MS = 400 * 24 * 60 * 60 * 1000;
/** Signed-in browsers per profile; signing in one more ends the oldest. */
export const OWNER_DEVICE_LIMIT = 3;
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

async function presentedDigest(cookies: string | null, secret: string | undefined) {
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
export const signInGuard = (pilot: OwnerPilot, signIn: { digest: string; generation: number }) => ({
  sql: `${enrolledAt} AND EXISTS(SELECT 1 FROM speaking_owner_devices d WHERE d.token_hash=? AND d.learner_id=? AND d.account_id=?
    AND d.project_id=? AND d.generation=? AND d.revoked_at IS NULL)`,
  params: [...enrolledParams(pilot, signIn.generation), signIn.digest, pilot.profile, pilot.account, pilot.project, signIn.generation],
});

/** The current enrollment generation for exactly this pilot, or null when it is not enrolled. */
export async function ownerEnrollment(db: Db, pilot: OwnerPilot) {
  const row = await db.prepare(`SELECT generation FROM speaking_owner_enrollments WHERE learner_id=? AND account_id=? AND subject_id=?
      AND project_id=? AND enrolled_at IS NOT NULL`).bind(pilot.profile, pilot.account, pilot.subject, pilot.project)
    .first<{ generation: number }>();
  return row?.generation ?? null;
}

/**
 * Enrolls the exact pilot after a code was verified. An existing enrollment for the same scope is kept. One for a
 * different account, notebook or project starts a new generation; one that was ended (sign-out everywhere, a trigger)
 * already moved to a new generation when it ended, so re-enrolling uses that one.
 */
export async function enrollOwner(db: Db, pilot: OwnerPilot, now = Date.now()) {
  const row = await db.prepare(`INSERT INTO speaking_owner_enrollments(learner_id,account_id,subject_id,project_id,generation,enrolled_at,updated_at)
      VALUES(?,?,?,?,1,?,?)
    ON CONFLICT(learner_id) DO UPDATE SET
      generation=CASE WHEN account_id=excluded.account_id AND subject_id=excluded.subject_id
        AND project_id=excluded.project_id THEN generation ELSE generation+1 END,
      enrolled_at=CASE WHEN enrolled_at IS NOT NULL AND account_id=excluded.account_id AND subject_id=excluded.subject_id
        AND project_id=excluded.project_id THEN enrolled_at ELSE excluded.enrolled_at END,
      account_id=excluded.account_id,subject_id=excluded.subject_id,project_id=excluded.project_id,updated_at=excluded.updated_at
    RETURNING generation`)
    .bind(pilot.profile, pilot.account, pilot.subject, pilot.project, now, now).first<{ generation: number }>();
  if (!row) throw new Error('Owner enrollment write not confirmed');
  return row.generation;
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
  await db.prepare('DELETE FROM speaking_owner_devices WHERE learner_id=? AND expires_at<=? RETURNING token_hash')
    .bind(pilot.profile, now).first();
  const saved = await db.prepare(`INSERT INTO speaking_owner_devices(token_hash,learner_id,account_id,project_id,created_at,expires_at,generation)
    SELECT ?,?,?,?,?,?,? WHERE ${enrolledAt} RETURNING token_hash`)
    .bind(digest, pilot.profile, pilot.account, pilot.project, now, now + OWNER_DEVICE_IDLE_MS, generation, ...enrolledParams(pilot, generation))
    .first<{ token_hash: string }>();
  if (saved?.token_hash !== digest) return null;
  await db.prepare(`UPDATE speaking_owner_devices SET revoked_at=? WHERE learner_id=? AND revoked_at IS NULL AND token_hash NOT IN
      (SELECT token_hash FROM speaking_owner_devices WHERE learner_id=? AND revoked_at IS NULL AND expires_at>?
        ORDER BY created_at DESC, token_hash DESC LIMIT ?) RETURNING token_hash`)
    .bind(now, pilot.profile, pilot.profile, now, OWNER_DEVICE_LIMIT).first();
  return deviceCookie(token, OWNER_DEVICE_MAX_MS / 1000, secure);
}

const openSignIn = `token_hash=? AND learner_id=? AND account_id=? AND project_id=? AND revoked_at IS NULL AND expires_at>?
  AND expires_at<=created_at+? AND generation IS NOT NULL AND ${enrolledAt.replace('e.generation=?', 'e.generation=speaking_owner_devices.generation')}`;
const openParams = (digest: string, pilot: OwnerPilot, now: number) =>
  [digest, pilot.profile, pilot.account, pilot.project, now, OWNER_DEVICE_MAX_MS, pilot.profile, pilot.account, pilot.subject, pilot.project];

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

/**
 * Renews an open sign-in on use: 180 more days, never past 400 days from sign-in. Returns its generation, or null
 * when it ended meanwhile.
 */
export async function touchOwnerDevice(db: Db, secret: string | undefined, pilot: OwnerPilot, cookies: string | null, now = Date.now()) {
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return null;
  const row = await db.prepare(`UPDATE speaking_owner_devices SET last_used_at=?, expires_at=MIN(?+?, created_at+?) WHERE ${openSignIn}
      RETURNING generation, expires_at`)
    .bind(now, now, OWNER_DEVICE_IDLE_MS, OWNER_DEVICE_MAX_MS, ...openParams(digest, pilot, now)).first<{ generation: number; expires_at: number }>();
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
 * "Đăng xuất bài Nói trên mọi máy": ends the enrollment (new generation), every sign-in and every short permit of the
 * pilot profile. The next use needs a new e-mailed code. Only ever removes access.
 */
export async function signOutOwnerEverywhere(db: Db, pilot: OwnerPilot, now = Date.now()) {
  await db.prepare(`UPDATE speaking_owner_enrollments SET generation=generation+1, enrolled_at=NULL, updated_at=?
      WHERE learner_id=? RETURNING generation`).bind(now, pilot.profile).first();
  await db.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE (learner_id=? OR account_id=?) AND revoked_at IS NULL RETURNING token_hash')
    .bind(now, pilot.profile, pilot.account).first();
  await db.prepare('DELETE FROM speaking_owner_permits WHERE learner_id=? RETURNING learner_id').bind(pilot.profile).first();
}
