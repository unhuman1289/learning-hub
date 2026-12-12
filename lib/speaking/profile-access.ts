import { householdAccessIdentity, householdMode, type HouseholdBindings } from '../household.ts';
import { householdProfileVisible } from '../profiles.ts';
import { sha256Hex } from '../hash.ts';
import { OWNER_RETENTION, type OwnerBindings } from './owner.ts';
import { profileNoticeHash } from './profile-notice.ts';

export type ProfileBindings = OwnerBindings & HouseholdBindings & {
  SPEAKING_AUDIO_FEEDBACK?:string;
  SPEAKING_ROOM?:unknown;
};
type Db = {prepare(sql:string):{bind(...params:unknown[]):{first<T>():Promise<T|null>}}};
export type SqlGuard = {sql:string;params:unknown[]};
type ProfileState = {account_id:string;generation:number;verified_at:number|null};

export function profileSpeakingConfigured(env:ProfileBindings) {
  return env.SPEAKING_OWNER_PILOT==='true' && !!householdMode(env);
}

export function profileSpeakingConfig(env:ProfileBindings) {
  const project=env.SPEAKING_OWNER_OPENAI_PROJECT ?? '';
  const count=Number(env.SPEAKING_OWNER_PER_DAY);
  if (!profileSpeakingConfigured(env) || !env.SPEAKING_ROOM || env.OPENAI_ENABLED!=='true' || !env.OPENAI_API_KEY ||
    env.SPEAKING_OWNER_RETENTION!==OWNER_RETENTION || !/^proj_[A-Za-z0-9]{8,64}$/.test(project) ||
    !env.PROFILE_COOKIE_SECRET || env.PROFILE_COOKIE_SECRET.length<32 || !Number.isSafeInteger(count) || count<1) return null;
  const cap=Math.min(3,count);
  return {project,quota:{owner:cap,total:cap},audio:env.SPEAKING_AUDIO_FEEDBACK==='true'};
}

const realEmail = "a.email_verified=1 AND a.email LIKE '_%@_%' AND a.email NOT LIKE '%@local.invalid'";
const eligibleAccounts = `FROM speaking_adult_accounts p JOIN speaking_adult_accounts a ON ${realEmail}`;

export async function profileIdentity(db:Db, env:ProfileBindings, learner:string, request:Request) {
  const personal=await householdAccessIdentity(request,env);
  if (!personal) return null;
  const row=await db.prepare(`SELECT p.id,p.email,a.email AS recipient,a.id AS account,v.generation,v.verified_at
    ${eligibleAccounts} LEFT JOIN speaking_profile_verifications v ON v.learner_id=p.id
    WHERE p.id=? AND a.id=coalesce(v.account_id,p.id) AND lower(a.email)=lower(?)`)
    .bind(learner,personal.email).first<{id:string;email:string;recipient:string;account:string;generation:number|null;verified_at:number|null}>();
  if (!row || !householdProfileVisible(row,env.HOUSEHOLD_LEGACY_PROFILE_IDS)) return null;
  return {account:row.account,recipient:row.recipient,generation:row.generation ?? 1,verifiedAt:row.verified_at,
    until:personal.until,session:await sha256Hex(JSON.stringify([learner,personal.session]))};
}
export type ProfileIdentity = NonNullable<Awaited<ReturnType<typeof profileIdentity>>>;

/** Persist a link only when the authenticated person owns the eligible account of this profile. */
export async function prepareProfileVerification(db:Db,learner:string,identity:ProfileIdentity) {
  await db.prepare(`INSERT OR IGNORE INTO speaking_profile_verifications(learner_id,account_id)
    SELECT p.id,a.id ${eligibleAccounts} WHERE p.id=? AND a.id=p.id AND a.id=? AND a.email=?`)
    .bind(learner,identity.account,identity.recipient).first();
  return db.prepare('SELECT * FROM speaking_profile_verifications WHERE learner_id=? AND account_id=? AND generation=? AND verified_at IS NULL')
    .bind(learner,identity.account,identity.generation).first<ProfileState>();
}

export function profileVerificationGuard(learner:string,identity:ProfileIdentity):SqlGuard {
  return {sql:`EXISTS(SELECT 1 FROM speaking_profile_verifications v
    JOIN speaking_adult_accounts p ON p.id=v.learner_id JOIN speaking_adult_accounts a ON a.id=v.account_id AND ${realEmail}
    WHERE v.learner_id=? AND a.id=? AND a.email=? AND v.generation=?)`,
    params:[learner,identity.account,identity.recipient,identity.generation]};
}

export async function profileGrantGuard(learner:string,project:string,revision:number) : Promise<SqlGuard> {
  return {sql:`EXISTS(SELECT 1 FROM speaking_profile_consents c JOIN speaking_profile_verifications v
    ON v.learner_id=c.learner_id AND v.account_id=c.account_id AND v.generation=c.generation
    JOIN speaking_adult_accounts p ON p.id=v.learner_id
    JOIN speaking_adult_accounts a ON a.id=v.account_id AND ${realEmail}
    WHERE c.learner_id=? AND c.revision=? AND c.project_id=? AND c.notice_hash=? AND c.action='grant'
      AND v.verified_at IS NOT NULL AND c.revision=(SELECT max(x.revision) FROM speaking_profile_consents x WHERE x.learner_id=c.learner_id))`,
    params:[learner,revision,project,await profileNoticeHash()]};
}

export async function profileConsentRevision(db:Db,learner:string) {
  const row=await db.prepare('SELECT max(revision) AS revision FROM speaking_profile_consents WHERE learner_id=?')
    .bind(learner).first<{revision:number|null}>();
  return row?.revision ?? 0;
}

export async function currentProfileGrant(db:Db,learner:string,project:string) {
  const revision=await profileConsentRevision(db,learner);
  if (!revision) return null;
  const guard=await profileGrantGuard(learner,project,revision);
  return await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.params).first() ? revision : null;
}

export async function grantProfileSpeaking(db:Db,learner:string,identity:ProfileIdentity,project:string,revision:number,hash:string,now=Date.now()) {
  if (hash!==await profileNoticeHash() || identity.verifiedAt===null) return false;
  const guard=profileVerificationGuard(learner,identity);
  return !!await db.prepare(`INSERT INTO speaking_profile_consents
    (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at)
    SELECT learner_id,?+1,account_id,generation,?,?,'grant',? FROM speaking_profile_verifications
    WHERE learner_id=? AND verified_at IS NOT NULL AND ${guard.sql}
      AND ?=coalesce((SELECT max(revision) FROM speaking_profile_consents WHERE learner_id=?),0)
    RETURNING revision`).bind(revision,project,hash,now,learner,...guard.params,revision,learner).first();
}

export async function profileSession(db:Db,env:ProfileBindings,learner:string,request:Request) {
  const identity=await profileIdentity(db,env,learner,request);
  return identity?.session ?? null;
}
