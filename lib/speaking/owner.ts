import { verifyPassword } from 'better-auth/crypto';
import { sha256Hex } from '../hash.ts';
import { householdMode, readCookie, signValue, verifyValue } from '../household.ts';
import { householdProfileVisible } from '../profiles.ts';

/**
 * Owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 * Separate from the household-wide SPEAKING_ENABLED path: it admits exactly one adult household profile,
 * and only after that person re-enters the password of their existing Hub account on this browser.
 * Everything missing, malformed or unproven fails closed.
 */
export type OwnerBindings = {
  HOUSEHOLD_GATE?: string;
  HOUSEHOLD_LEGACY_PROFILE_IDS?: string;
  PROFILE_COOKIE_SECRET?: string;
  OPENAI_ENABLED?: string;
  OPENAI_API_KEY?: string;
  SPEAKING_OWNER_API_KEY_V1?: string;
  SPEAKING_OWNER_PILOT?: string;
  SPEAKING_OWNER_PROFILE_ID?: string;
  SPEAKING_OWNER_ACCOUNT_ID?: string;
  SPEAKING_OWNER_OPENAI_PROJECT?: string;
  SPEAKING_OWNER_RETENTION?: string;
  SPEAKING_OWNER_PER_DAY?: string;
};
export type OwnerPilot = { profile: string; account: string; project: string; quota: { owner: number; total: number } };
type Db = { prepare(sql: string): { bind(...values: unknown[]): { first<T>(): Promise<T | null> } } };

/** The only retention mode this pilot discloses. It is OpenAI's documented default, not Zero Data Retention. */
export const OWNER_RETENTION = 'openai-standard-30d';
export const OWNER_COOKIE = 'lh_speaking_owner';
export const OWNER_STEP_UP_MS = 15 * 60 * 1000;
export const OWNER_STEP_UP_CODE = 'owner_step_up';
const ownerPath = '/api';
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const projectPattern = /^proj_[A-Za-z0-9]{8,64}$/;
const maxPerDay = 3;

export function ownerPilot(env: OwnerBindings): OwnerPilot | null {
  const profile = env.SPEAKING_OWNER_PROFILE_ID ?? '', account = env.SPEAKING_OWNER_ACCOUNT_ID ?? '';
  const project = env.SPEAKING_OWNER_OPENAI_PROJECT ?? '', perDay = Number(env.SPEAKING_OWNER_PER_DAY);
  if (env.SPEAKING_OWNER_PILOT !== 'true' || !householdMode(env) || env.OPENAI_ENABLED !== 'true' || !env.SPEAKING_OWNER_API_KEY_V1 || env.SPEAKING_OWNER_API_KEY_V1===env.OPENAI_API_KEY
    || !env.PROFILE_COOKIE_SECRET || env.PROFILE_COOKIE_SECRET.length < 32 || env.SPEAKING_OWNER_RETENTION !== OWNER_RETENTION
    || !idPattern.test(profile) || !idPattern.test(account) || !projectPattern.test(project)
    || !Number.isSafeInteger(perDay) || perDay < 1) return null;
  const capped = Math.min(perDay, maxPerDay);
  return { profile, account, project, quota: { owner: capped, total: capped } };
}

/**
 * The configured profile is visible in the household, active and an adult without a guardian link, and the configured
 * Hub account is active, email-verified and has a password. Read on every admission, so a later role change closes it.
 */
export async function ownerEligible(db: Db, pilot: OwnerPilot, env: OwnerBindings) {
  const row = await db.prepare(`SELECT p.id,p.email FROM user p
      JOIN learner_settings s ON s.user_id=p.id AND s.role='adult'
      JOIN user a ON a.id=? AND a.status='active' AND a.email_verified=1 AND COALESCE(a.role,'') IN ('admin','learner')
      JOIN account c ON c.user_id=a.id AND c.account_id=a.id AND c.provider_id='credential' AND c.password IS NOT NULL
    WHERE p.id=? AND p.status='active' AND COALESCE(p.role,'') IN ('admin','learner')
      AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=p.id OR g.learner_id=a.id)`)
    .bind(pilot.account, pilot.profile).first<{ id: string; email: string }>();
  return !!row && householdProfileVisible(row, env.HOUSEHOLD_LEGACY_PROFILE_IDS);
}

/** Checks the password of the configured Hub account with Better Auth's own hasher. Never creates an account session. */
export async function verifyOwnerPassword(db: Db, pilot: OwnerPilot, password: unknown,
  verify: (input: { hash: string; password: string }) => Promise<boolean> = verifyPassword) {
  if (typeof password !== 'string' || password.length < 1 || password.length > 128) return false;
  const row = await db.prepare(`SELECT c.password AS hash FROM account c JOIN user a ON a.id=c.user_id
    WHERE c.user_id=? AND c.account_id=? AND c.provider_id='credential' AND c.password IS NOT NULL
      AND a.status='active' AND a.email_verified=1`).bind(pilot.account, pilot.account).first<{ hash: string }>();
  if (!row?.hash) return false;
  try { return await verify({ hash: row.hash, password }); } catch { return false; }
}

const stepUpValue = (pilot: OwnerPilot, expiresAt: number, nonce: string) =>
  `speaking-owner:v1:${pilot.profile}:${pilot.account}:${pilot.project}:${expiresAt}:${nonce}`;

function ownerCookie(value: string, maxAgeSeconds: number, secure: boolean) {
  return `${OWNER_COOKIE}=${encodeURIComponent(value)}; Path=${ownerPath}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

export async function issueOwnerStepUp(db: Db, secret: string | undefined, pilot: OwnerPilot, secure: boolean, now = Date.now()) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const expiresAt = now + OWNER_STEP_UP_MS;
  const signed = await signValue(secret, stepUpValue(pilot, expiresAt, nonce));
  const hash = await sha256Hex(signed);
  const saved = await db.prepare(`INSERT INTO speaking_owner_permits(learner_id,permit_hash,account_id,project_id,expires_at) VALUES(?,?,?,?,?)
    ON CONFLICT(learner_id) DO UPDATE SET permit_hash=excluded.permit_hash,account_id=excluded.account_id,project_id=excluded.project_id,expires_at=excluded.expires_at RETURNING learner_id`)
    .bind(pilot.profile,hash,pilot.account,pilot.project,expiresAt).first<{learner_id:string}>();
  if (saved?.learner_id!==pilot.profile) throw new Error('Owner permit write not confirmed');
  return ownerCookie(signed, OWNER_STEP_UP_MS / 1000, secure);
}

export function clearOwnerStepUp(secure: boolean) {
  return ownerCookie('', 0, secure);
}

/** True only for this exact profile/account/project and an unexpired, untampered step-up from this browser. */
export async function ownerPermitHash(db: Db, cookies: string | null, secret: string | undefined, pilot: OwnerPilot, learner: string, now = Date.now()) {
  if (learner !== pilot.profile) return null;
  const raw = readCookie(cookies, OWNER_COOKIE);
  const value = await verifyValue(secret, raw);
  const match = value && /^speaking-owner:v1:([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128}):(proj_[A-Za-z0-9]{8,64}):([1-9]\d{0,15}):([a-f0-9]{32})$/.exec(value);
  if (!match || !raw) return null;
  const expiresAt = Number(match[4]);
  if (match[1]!==pilot.profile || match[2]!==pilot.account || match[3]!==pilot.project ||
      expiresAt<=now || expiresAt>now+OWNER_STEP_UP_MS) return null;
  const hash = await sha256Hex(raw);
  return await ownerPermitActive(db,pilot,hash,now) ? hash : null;
}

export async function ownerPermitActive(db: Db, pilot:OwnerPilot, hash:string, now:number) {
  return !!await db.prepare('SELECT 1 FROM speaking_owner_permits WHERE learner_id=? AND permit_hash=? AND account_id=? AND project_id=? AND expires_at>?')
     .bind(pilot.profile,hash,pilot.account,pilot.project,now).first();
}

/** A different browser cannot revoke this permit by selecting the same public profile. */
export async function revokeOwnerStepUp(db:Db,cookies:string|null,secret:string|undefined) {
  const raw=readCookie(cookies,OWNER_COOKIE);
  if (!raw) return null;
  const value=await verifyValue(secret,raw);
  const profile=value && /^speaking-owner:v1:([A-Za-z0-9_-]{1,128}):/.exec(value)?.[1];
  if (!profile) return null;
  const hash=await sha256Hex(raw);
  const revoked=await db.prepare('DELETE FROM speaking_owner_permits WHERE learner_id=? AND permit_hash=? RETURNING learner_id')
    .bind(profile,hash).first<{learner_id:string}>();
  return revoked ? {profile,hash} : null;
}
