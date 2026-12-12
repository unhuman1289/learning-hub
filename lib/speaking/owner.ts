import { sha256Hex } from '../hash.ts';
import { householdMode, readCookie, signValue, verifyValue } from '../household.ts';
import { householdProfileVisible } from '../profiles.ts';

/**
 * Owner-only Speaking pilot (docs/ops/SPEAKING-OWNER-PILOT.md).
 * Separate from the household-wide SPEAKING_ENABLED path: it admits exactly one adult household profile, and only
 * after this browser enters a one-time code e-mailed to the verified address of the configured Hub account
 * (lib/speaking/owner-code.ts).
 * Everything missing, malformed or unproven fails closed.
 */
export type OwnerBindings = {
  HOUSEHOLD_GATE?: string;
  HOUSEHOLD_LEGACY_PROFILE_IDS?: string;
  PROFILE_COOKIE_SECRET?: string;
  OPENAI_ENABLED?: string;
  OPENAI_API_KEY?: string;
  SPEAKING_OWNER_PILOT?: string;
  SPEAKING_OWNER_PROFILE_ID?: string;
  SPEAKING_OWNER_ACCOUNT_ID?: string;
  SPEAKING_OWNER_SUBJECT_ID?: string;
  SPEAKING_OWNER_OPENAI_PROJECT?: string;
  SPEAKING_OWNER_RETENTION?: string;
  SPEAKING_OWNER_PER_DAY?: string;
};
export type OwnerPilot = { profile: string; account: string; subject: string; project: string; quota: { owner: number; total: number } };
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
  const subject = env.SPEAKING_OWNER_SUBJECT_ID ?? '';
  if (env.SPEAKING_OWNER_PILOT !== 'true' || !householdMode(env) || env.OPENAI_ENABLED !== 'true' || !env.OPENAI_API_KEY
    || !env.PROFILE_COOKIE_SECRET || env.PROFILE_COOKIE_SECRET.length < 32 || env.SPEAKING_OWNER_RETENTION !== OWNER_RETENTION
    || !idPattern.test(profile) || !idPattern.test(account) || !/^sub_[0-9a-f]{20}$/.test(subject) || !projectPattern.test(project)
    || !Number.isSafeInteger(perDay) || perDay < 1) return null;
  const capped = Math.min(perDay, maxPerDay);
  return { profile, account, subject, project, quota: { owner: capped, total: capped } };
}

/**
 * The configured profile is visible in the household, active and an adult without a guardian link, and the configured
 * Hub account is active with a verified, real e-mail address. Read on every admission, so a later change closes it.
 */
export async function ownerEligible(db: Db, pilot: OwnerPilot, env: OwnerBindings) {
  const row = await db.prepare(`SELECT p.id,p.email FROM user p
      JOIN learner_settings s ON s.user_id=p.id AND s.role='adult'
      JOIN user a ON a.id=? AND a.status='active' AND a.email_verified=1 AND COALESCE(a.role,'') IN ('admin','learner')
        AND a.email LIKE '_%@_%' AND a.email NOT LIKE '%@local.invalid'
    WHERE p.id=? AND p.status='active' AND COALESCE(p.role,'') IN ('admin','learner')
      AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=p.id OR g.learner_id=a.id)`)
    .bind(pilot.account, pilot.profile).first<{ id: string; email: string }>();
  return !!row && householdProfileVisible(row, env.HOUSEHOLD_LEGACY_PROFILE_IDS);
}

const stepUpValue = (pilot: OwnerPilot, expiresAt: number, nonce: string) =>
  `speaking-owner:v1:${pilot.profile}:${pilot.account}:${pilot.project}:${expiresAt}:${nonce}`;

function ownerCookie(value: string, maxAgeSeconds: number, secure: boolean) {
  return `${OWNER_COOKIE}=${encodeURIComponent(value)}; Path=${ownerPath}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

/** Raised when the enrollment or sign-in a permit depends on ended while the request was running. */
export class OwnerScopeChanged extends Error { constructor() { super('Owner scope changed'); } }

/**
 * Issues the short permit. `guard` is SQL that must still hold in the same statement (the enrollment generation or
 * this browser's sign-in), so a sign-out or eligibility change that lands mid-request leaves no permit behind.
 */
export async function issueOwnerStepUp(db: Db, secret: string | undefined, pilot: OwnerPilot, secure: boolean,
  guard: { sql: string; params: unknown[]; sourceDevice?:string }, now = Date.now()) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const expiresAt = now + OWNER_STEP_UP_MS;
  const signed = await signValue(secret, stepUpValue(pilot, expiresAt, nonce));
  const hash = await sha256Hex(signed);
  const saved = await db.prepare(`INSERT INTO speaking_owner_permits(learner_id,permit_hash,account_id,project_id,expires_at,source_device_hash)
    SELECT ?,?,?,?,?,? WHERE ${guard.sql}
    ON CONFLICT(learner_id) DO UPDATE SET permit_hash=excluded.permit_hash,account_id=excluded.account_id,project_id=excluded.project_id,expires_at=excluded.expires_at,
      source_device_hash=excluded.source_device_hash RETURNING learner_id`)
    .bind(pilot.profile,hash,pilot.account,pilot.project,expiresAt,guard.sourceDevice ?? null,...guard.params).first<{learner_id:string}>();
  if (saved?.learner_id!==pilot.profile) throw new OwnerScopeChanged();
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

/** New permits renewed from a legacy device end with their source browser. Unbound pilot permits keep their original TTL. */
export function ownerPermitSourceSql(permit:string) {
  return `(${permit}.source_device_hash IS NULL OR EXISTS(SELECT 1 FROM speaking_owner_devices src
    JOIN speaking_owner_enrollments se ON se.learner_id=src.learner_id AND se.account_id=src.account_id
      AND se.project_id=src.project_id AND se.generation=src.generation AND se.enrolled_at IS NOT NULL
    WHERE src.token_hash=${permit}.source_device_hash AND src.learner_id=${permit}.learner_id
      AND src.account_id=${permit}.account_id AND src.project_id=${permit}.project_id AND src.revoked_at IS NULL AND src.expires_at>?))`;
}

export async function ownerPermitActive(db: Db, pilot:OwnerPilot, hash:string, now:number) {
  return !!await db.prepare(`SELECT 1 FROM speaking_owner_permits p WHERE p.learner_id=? AND p.permit_hash=?
    AND p.account_id=? AND p.project_id=? AND p.expires_at>? AND ${ownerPermitSourceSql('p')}`)
     .bind(pilot.profile,hash,pilot.account,pilot.project,now,now).first();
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
