import { readCookie } from '../household.ts';
import type { OwnerPilot } from './owner.ts';

/**
 * "Ghi nhớ thiết bị này" for the owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 * After the e-mailed code was verified, and only when the owner ticks the box, this browser gets a random token in an
 * HttpOnly, SameSite=Strict cookie. The database keeps only a keyed digest. The token never opens a call: it only lets
 * the same profile renew the short owner permit, and the household gate, the current profile, eligibility, consent
 * and Start are still checked as before.
 * A grant ends after 30 days (no sliding), on "Quên thiết bị" or lock, on any profile switch in this browser, on a
 * change of e-mail, role or status, or a guardian link (migration 0061). Ended grants never come back.
 */
type Statement = { bind(...values: unknown[]): { first<T>(): Promise<T | null> } };
type Db = { prepare(sql: string): Statement };

export const OWNER_DEVICE_COOKIE = 'lh_speaking_device';
export const OWNER_DEVICE_MS = 30 * 24 * 60 * 60 * 1000;
/** Remembered browsers per profile; enrolling one more ends the oldest. */
export const OWNER_DEVICE_LIMIT = 3;
// /api/profiles must see the cookie to end the grant on a profile switch.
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

/**
 * Remembers this browser for the pilot profile. Call only right after a verified code. Any grant this browser already
 * held is ended first, so a token is never reused.
 */
export async function rememberOwnerDevice(db: Db, secret: string | undefined, pilot: OwnerPilot, cookies: string | null,
  secure: boolean, now = Date.now()) {
  if (!secret || secret.length < 32) throw new Error('Owner device secret missing');
  await forgetOwnerDevice(db, cookies, secret, now);
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const digest = await tokenDigest(secret, token);
  await db.prepare('DELETE FROM speaking_owner_devices WHERE learner_id=? AND expires_at<=? RETURNING token_hash')
    .bind(pilot.profile, now).first();
  const saved = await db.prepare(`INSERT INTO speaking_owner_devices(token_hash,learner_id,account_id,project_id,created_at,expires_at)
    VALUES(?,?,?,?,?,?) RETURNING token_hash`)
    .bind(digest, pilot.profile, pilot.account, pilot.project, now, now + OWNER_DEVICE_MS).first<{ token_hash: string }>();
  if (saved?.token_hash !== digest) throw new Error('Owner device write not confirmed');
  await db.prepare(`UPDATE speaking_owner_devices SET revoked_at=? WHERE learner_id=? AND revoked_at IS NULL AND token_hash NOT IN
      (SELECT token_hash FROM speaking_owner_devices WHERE learner_id=? AND revoked_at IS NULL AND expires_at>?
        ORDER BY created_at DESC, token_hash DESC LIMIT ?) RETURNING token_hash`)
    .bind(now, pilot.profile, pilot.profile, now, OWNER_DEVICE_LIMIT).first();
  return deviceCookie(token, OWNER_DEVICE_MS / 1000, secure);
}

/** When this browser's grant for exactly this pilot profile, account and project is still open, its expiry. */
export async function ownerDeviceUntil(db: Db, secret: string | undefined, pilot: OwnerPilot, learner: string,
  cookies: string | null, now = Date.now()) {
  if (learner !== pilot.profile) return null;
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return null;
  const row = await db.prepare(`SELECT expires_at FROM speaking_owner_devices WHERE token_hash=? AND learner_id=? AND account_id=?
      AND project_id=? AND revoked_at IS NULL AND expires_at>? AND expires_at<=created_at+?`)
    .bind(digest, pilot.profile, pilot.account, pilot.project, now, OWNER_DEVICE_MS).first<{ expires_at: number }>();
  return row?.expires_at ?? null;
}

/** Records use of an open grant. Returns false when the grant ended meanwhile. */
export async function touchOwnerDevice(db: Db, secret: string | undefined, pilot: OwnerPilot, cookies: string | null, now = Date.now()) {
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return false;
  return !!await db.prepare(`UPDATE speaking_owner_devices SET last_used_at=? WHERE token_hash=? AND learner_id=? AND account_id=?
      AND project_id=? AND revoked_at IS NULL AND expires_at>? RETURNING token_hash`)
    .bind(now, digest, pilot.profile, pilot.account, pilot.project, now).first();
}

/** Ends whatever grant this browser holds, for any profile. Only ever removes access. */
export async function forgetOwnerDevice(db: Db, cookies: string | null, secret: string | undefined, now = Date.now()) {
  const digest = await presentedDigest(cookies, secret);
  if (!digest) return false;
  return !!await db.prepare('UPDATE speaking_owner_devices SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL RETURNING token_hash')
    .bind(now, digest).first();
}
