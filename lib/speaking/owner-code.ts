import { escapeHtml, sendAuthEmail, type ResendBindings } from '../auth/email.ts';
import { sha256Hex } from '../hash.ts';
import { householdSessionKey, readCookie, type HouseholdBindings } from '../household.ts';
import type { OwnerBindings, OwnerPilot } from './owner.ts';
import type { SqlGuard } from './profile-access.ts';
import { ownerGeneration } from './owner-device.ts';

/**
 * One-time e-mail code for the owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 * The recipient is read from the configured, verified Hub account and never from the browser. The code is random,
 * stored only as a keyed digest, bound to the household session and a nonce cookie of the browser that asked for it,
 * expires after ten minutes, allows a few attempts and opens at most one permit.
 */
export type OwnerCodeBindings = OwnerBindings & HouseholdBindings & ResendBindings;
type Statement = { bind(...values: unknown[]): { first<T>(): Promise<T | null> } };
type Db = { prepare(sql: string): Statement };

export const OWNER_CODE_COOKIE = 'lh_speaking_code';
export const OWNER_CODE_MS = 10 * 60 * 1000;
export const OWNER_CODE_ATTEMPTS = 5;
export const OWNER_CODE_HOLD_MS = 60 * 1000;
export const OWNER_CODE_SENDS = 5;
export const OWNER_CODE_WINDOW_MS = 60 * 60 * 1000;
const codePath = '/api';
const nonceShape = /^[a-f0-9]{32}$/;

export type SendOutcome = { status: 'sent'; cookie: string } | { status: 'held' } | { status: 'failed' };
type ProfileCode = { generation:number; recipient:string; guard:SqlGuard; selection:string };

export type VerifyOutcome = 'verified' | 'rejected';

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');

/** Six uniformly random digits from the platform CSPRNG. */
export function newOwnerCode(random: (values: Uint32Array) => Uint32Array = values => crypto.getRandomValues(values)) {
  const limit = 4_294_000_000; // largest multiple of 10^6 below 2^32, so every code is equally likely
  for (;;) {
    const [value] = random(new Uint32Array(1));
    if (value < limit) return String(value % 1_000_000).padStart(6, '0');
  }
}

async function codeDigest(secret: string, pilot: OwnerPilot, binding: string, code: string, profile=false) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key,
    new TextEncoder().encode(`speaking-owner-code:v${profile ? 2 : 1}:${pilot.profile}:${pilot.account}:${pilot.project}:${binding}:${code}`)));
}

function sameHex(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The household session this request came through plus this browser's code nonce; null when either is missing. */
async function requestBinding(request: Request, env: OwnerCodeBindings, nonce: string | null,selection?:string) {
  const session = await householdSessionKey(request, env);
  return session && nonce && nonceShape.test(nonce) ? sha256Hex(`speaking-owner-code-binding:${session}:${nonce}${selection ? `:${selection}` : ''}`) : null;
}

function codeCookie(value: string, maxAgeSeconds: number, secure: boolean) {
  return `${OWNER_CODE_COOKIE}=${value}; Path=${codePath}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}
export const clearLegacyOwnerCode = (secure:boolean) =>
  `${OWNER_CODE_COOKIE}=; Path=/api/speaking/owner; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
export const clearOwnerCode = (secure: boolean) => codeCookie('', 0, secure);

/** The configured account's verified address. Never taken from the request. */
function ownerRecipient(db: Db, pilot: OwnerPilot) {
  return db.prepare(`SELECT email FROM user WHERE id=? AND status='active' AND email_verified=1
      AND COALESCE(role,'') IN ('admin','learner') AND email LIKE '_%@_%' AND email NOT LIKE '%@local.invalid'`)
    .bind(pilot.account).first<{ email: string }>();
}

/** Masks an address for display, e.g. "a•••@u•••.de": enough to recognise the mailbox, not to read it out. */
export function maskEmail(email: string) {
  const at = email.lastIndexOf('@');
  if (at < 1) return null;
  const domain = email.slice(at + 1), dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain, tld = dot > 0 ? domain.slice(dot) : '';
  return `${email[0]}•••@${host[0] ?? ''}•••${tld}`;
}

/** The masked form of exactly the address a code would be sent to, or null when none qualifies. */
export async function ownerRecipientHint(db: Db, pilot: OwnerPilot) {
  const recipient = await ownerRecipient(db, pilot);
  return recipient?.email ? maskEmail(recipient.email) : null;
}

/**
 * Claims a send slot, then e-mails a fresh code. A send within a minute of the previous one, or beyond five an hour,
 * is held without e-mail. A new code replaces any earlier one. Delivery failure leaves the code unusable.
 */
export async function sendOwnerCode(db: Db, env: OwnerCodeBindings, pilot: OwnerPilot, request: Request,
  now = Date.now(), fetcher: typeof fetch = fetch, profile?:ProfileCode): Promise<SendOutcome> {
  const secret = env.PROFILE_COOKIE_SECRET;
  const recipient = await ownerRecipient(db, pilot);
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  const binding = await requestBinding(request, env, nonce,profile?.selection);
  if (!secret || !recipient?.email || !binding || (profile && profile.recipient!==recipient.email)) return { status: 'failed' };
  const code = newOwnerCode();
  const digest = await codeDigest(secret, pilot, binding, code, !!profile);
  // The code belongs to the enrollment generation current now; a later sign-out or eligibility change outdates it.
  const generation = profile?.generation ?? await ownerGeneration(db, pilot, now);
  const extraColumn = profile ? ',profile_code' : '';
  const extraValue = profile ? ',1' : '';
  const guard = profile?.guard ?? {sql:'1',params:[]};
  const stale = now - OWNER_CODE_WINDOW_MS;
  const claimed = await db.prepare(`INSERT INTO speaking_owner_codes
      (learner_id,account_id,project_id,binding_hash,code_digest,state,attempts,sent_at,expires_at,sends,window_started_at,generation${extraColumn})
    SELECT ?1,?2,?3,?4,?5,'sending',0,?6,?7,1,?6,?11${extraValue} WHERE ${guard.sql}
    ON CONFLICT(learner_id) DO UPDATE SET account_id=excluded.account_id,project_id=excluded.project_id,
      binding_hash=excluded.binding_hash,code_digest=excluded.code_digest,state='sending',attempts=0,generation=excluded.generation,
      sent_at=excluded.sent_at,expires_at=excluded.expires_at${profile ? ',profile_code=1' : ''},
      sends=CASE WHEN window_started_at<=?8 THEN 1 ELSE sends+1 END,
      window_started_at=CASE WHEN window_started_at<=?8 THEN excluded.window_started_at ELSE window_started_at END
    WHERE sent_at<=?9 AND (window_started_at<=?8 OR sends<?10)
    RETURNING learner_id`)
    .bind(pilot.profile, pilot.account, pilot.project, binding, digest, now, now + OWNER_CODE_MS, stale, now - OWNER_CODE_HOLD_MS, OWNER_CODE_SENDS,
      generation,...guard.params)
    .first<{ learner_id: string }>();
  if (claimed?.learner_id !== pilot.profile) return { status: 'held' };
  const settle = (state: 'sent' | 'failed') => db.prepare(`UPDATE speaking_owner_codes SET state=?
    WHERE learner_id=? AND code_digest=? AND state='sending' AND (${state==='sent' ? guard.sql : '1'}) RETURNING learner_id`)
    .bind(state,pilot.profile,digest,...(state==='sent' ? guard.params : [])).first<{ learner_id: string }>();
  const minutes = OWNER_CODE_MS / 60_000;
  const text = `Mã mở bài Nói: ${code}\n\nMã dùng được một lần trong ${minutes} phút, chỉ trên trình duyệt vừa yêu cầu. ` +
    'Nếu bạn không yêu cầu mã này, hãy bỏ qua thư.';
  try {
    await sendAuthEmail(env, {
      to: recipient.email,
      subject: 'Mã mở bài Nói',
      text,
      html: `<p>Mã mở bài Nói: <strong>${escapeHtml(code)}</strong></p><p>Mã dùng được một lần trong ${minutes} phút, chỉ trên trình duyệt vừa yêu cầu. Nếu bạn không yêu cầu mã này, hãy bỏ qua thư.</p>`,
    }, fetcher);
  } catch {
    // Delivery is uncertain: never let this code open a permit. The provider error is not logged or returned.
    await settle('failed').catch(() => null);
    return { status: 'failed' };
  }
  if ((await settle('sent'))?.learner_id !== pilot.profile) return { status: 'failed' };
  return { status: 'sent', cookie: codeCookie(nonce, OWNER_CODE_MS / 1000, new URL(request.url).protocol === 'https:') };
}

/**
 * Counts the attempt first, then compares the keyed digest, then consumes the code with a single conditional write
 * that also requires the enrollment generation the code was sent under to be still current. Returns that generation,
 * or null. Wrong, expired, used, failed, replaced, outdated, other-browser and other-session codes all give null.
 */
export async function consumeOwnerCode(db: Db, env: OwnerCodeBindings, pilot: OwnerPilot, request: Request, code: string,
  now = Date.now(), profile?:ProfileCode): Promise<number | null> {
  const secret = env.PROFILE_COOKIE_SECRET;
  const binding = await requestBinding(request, env, readCookie(request.headers.get('cookie'), OWNER_CODE_COOKIE),profile?.selection);
  if (!secret || !binding || !/^\d{6}$/.test(code)) return null;
  const counted = await db.prepare(`UPDATE speaking_owner_codes SET attempts=attempts+1
    WHERE learner_id=? AND account_id=? AND project_id=? AND binding_hash=? AND state='sent' AND expires_at>? AND attempts<?
    RETURNING code_digest`).bind(pilot.profile, pilot.account, pilot.project, binding, now, OWNER_CODE_ATTEMPTS)
    .first<{ code_digest: string }>();
  const digest = await codeDigest(secret, pilot, binding, code, !!profile);
  if (!counted || !sameHex(counted.code_digest, digest)) return null;
  const guard = profile ? {sql:`profile_code=1 AND generation=? AND ${profile.guard.sql}`,
    params:[profile.generation,...profile.guard.params]} : {
    sql:`generation=(SELECT e.generation FROM speaking_owner_enrollments e WHERE e.learner_id=? AND e.account_id=?
        AND e.subject_id=? AND e.project_id=?)`,
    params:[pilot.profile,pilot.account,pilot.subject,pilot.project],
  };
  const used = await db.prepare(`UPDATE speaking_owner_codes SET state='used'${profile ? ',profile_code=2' : ''}
    WHERE learner_id=? AND code_digest=? AND binding_hash=? AND state='sent' AND expires_at>?
      AND ${guard.sql}
    RETURNING learner_id, generation`)
    .bind(pilot.profile,digest,binding,now,...guard.params)
    .first<{ learner_id: string; generation: number }>();
  return used?.learner_id === pilot.profile ? used.generation : null;
}

/** consumeOwnerCode as a plain outcome. */
export async function verifyOwnerCode(db: Db, env: OwnerCodeBindings, pilot: OwnerPilot, request: Request, code: string,
  now = Date.now()): Promise<VerifyOutcome> {
  return await consumeOwnerCode(db, env, pilot, request, code, now) === null ? 'rejected' : 'verified';
}

/**
 * Whether this browser, in this household session, has a delivered code that can still be entered. Read-only, so a
 * Safari tab reloaded after a trip to the mail app shows the code field again instead of asking for a new code.
 */
export async function ownerCodePending(db: Db, env: OwnerCodeBindings, pilot: OwnerPilot, request: Request, now = Date.now(), profile?:Pick<ProfileCode,'generation'|'selection'>) {
  const binding = await requestBinding(request, env, readCookie(request.headers.get('cookie'), OWNER_CODE_COOKIE),profile?.selection);
  if (!binding) return false;
  return !!await db.prepare(`SELECT 1 FROM speaking_owner_codes WHERE learner_id=? AND account_id=? AND project_id=?
      AND binding_hash=? AND state='sent' AND expires_at>? AND attempts<?
      ${profile ? 'AND profile_code=1 AND generation=?' : ''}`)
    .bind(pilot.profile, pilot.account, pilot.project, binding, now, OWNER_CODE_ATTEMPTS,...(profile ? [profile.generation] : [])).first();
}

/** Forgets any code this browser asked for. Only ever removes access. */
export async function revokeOwnerCode(db: Db, request: Request, env: OwnerCodeBindings,selection?:string) {
  const nonce = readCookie(request.headers.get('cookie'), OWNER_CODE_COOKIE);
  const binding = await requestBinding(request, env, nonce,selection);
  if (!binding) return;
  await db.prepare("UPDATE speaking_owner_codes SET state='failed' WHERE binding_hash IN (?,?) AND state IN ('sending','sent') RETURNING learner_id")
    .bind(binding,selection ? await requestBinding(request,env,nonce) : null).first();
}
