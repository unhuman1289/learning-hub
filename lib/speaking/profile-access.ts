import { householdAccessIdentity, householdMode, householdSessionKey, signValue, type HouseholdBindings } from '../household.ts';
import { householdProfileVisible } from '../profiles.ts';
import { sha256Hex } from '../hash.ts';
import { OWNER_RETENTION, ownerPermitHash, ownerPermitSourceSql, type OwnerBindings } from './owner.ts';
import { presentedDigest } from './owner-device.ts';
import { getSpeakingSelection, speakingSelectionSql } from './self-declaration-context.ts';
import { profileNoticeHash, shortAudioNoticeHash } from './profile-notice.ts';

export type ProfileBindings = OwnerBindings & HouseholdBindings & {
  SPEAKING_AUDIO_FEEDBACK?:string;
  SPEAKING_ROOM?:unknown;
};
type Db = {prepare(sql:string):{bind(...params:unknown[]):{first<T>():Promise<T|null>}}};
export type SqlGuard = {sql:string;params:unknown[]};

export function fullSpeakingAudioEnabled(env:ProfileBindings,learner:string) {
  return env.SPEAKING_AUDIO_FEEDBACK==='true' && !!learner && env.SPEAKING_OWNER_PROFILE_ID===learner;
}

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
  return {project,quota:{owner:cap,total:cap}};
}

type ProofKind='access'|'device'|'permit';
type Proof={kind:ProofKind;session:string;until:number};
type Candidate={account:string;recipient:string;generation:number;verifiedAt:number|null};
export type ProfileIdentity=Candidate & Proof;

export async function profileSelection(db:Db,env:ProfileBindings,learner:string,request:Request) {
  return getSpeakingSelection(db,request.headers.get('cookie'),env.PROFILE_COOKIE_SECRET,learner);
}

export async function profileCandidate(db:Db,env:ProfileBindings,learner:string,request:Request) {
  const personal=await householdAccessIdentity(request,env);
  const allowSelf=!!personal; // A shared door may only use an already proven profile-to-account link.
  const row=await db.prepare(`SELECT p.id,p.email,a.email AS recipient,a.id AS account,v.generation,v.verified_at
    FROM speaking_adult_accounts p LEFT JOIN speaking_profile_verifications v ON v.learner_id=p.id
    JOIN speaking_verified_accounts a ON a.id=coalesce(v.account_id,CASE WHEN ?=1 THEN p.id END)
    WHERE p.id=? AND (? IS NULL OR lower(a.email)=lower(?))`)
    .bind(Number(allowSelf),learner,personal?.email ?? null,personal?.email ?? null)
    .first<{id:string;email:string;recipient:string;account:string;generation:number|null;verified_at:number|null}>();
  if (!row || !householdProfileVisible(row,env.HOUSEHOLD_LEGACY_PROFILE_IDS) ||
      (householdMode(env)==='access' && !personal)) return null;
  return {candidate:{account:row.account,recipient:row.recipient,generation:row.generation ?? 1,verifiedAt:row.verified_at},personal};
}

/** The legacy proof remains usable for withdrawal even when this mailbox cannot upgrade. */
export async function legacyPersonalProof(db:Db,env:ProfileBindings,learner:string,request:Request,now=Date.now()) {
  if (!await householdSessionKey(request,env)) return null;
  const row=await db.prepare(`SELECT account_id,subject_id,project_id,generation FROM speaking_owner_enrollments
    WHERE learner_id=? AND enrolled_at IS NOT NULL`).bind(learner)
    .first<{account_id:string;subject_id:string;project_id:string;generation:number}>();
  if (!row) return null;
  const cookies=request.headers.get('cookie');
  const digest=await presentedDigest(cookies,env.PROFILE_COOKIE_SECRET);
  if (digest) {
    const device=await db.prepare(`SELECT expires_at FROM speaking_owner_devices
      WHERE token_hash=? AND learner_id=? AND account_id=? AND project_id=? AND generation=? AND revoked_at IS NULL AND expires_at>?`)
      .bind(digest,learner,row.account_id,row.project_id,row.generation,now).first<{expires_at:number}>();
    if (device) return {account:row.account_id,kind:'device' as const,session:digest,until:device.expires_at};
  }
  const scope={profile:learner,account:row.account_id,subject:row.subject_id,project:row.project_id,quota:{owner:0,total:0}};
  const permit=await ownerPermitHash(db,cookies,env.PROFILE_COOKIE_SECRET,scope,learner,now);
  if (!permit) return null;
  const active=await db.prepare('SELECT expires_at FROM speaking_owner_permits WHERE learner_id=? AND permit_hash=?')
    .bind(learner,permit).first<{expires_at:number}>();
  return active && {account:row.account_id,kind:'permit' as const,session:permit,until:active.expires_at};
}

export async function profileIdentity(db:Db,env:ProfileBindings,learner:string,request:Request,now=Date.now()):Promise<ProfileIdentity|null> {
  const subject=await profileCandidate(db,env,learner,request);
  if (!subject) return null;
  const {candidate,personal}=subject;
  if (personal) {
    const selection=await profileSelection(db,env,learner,request);
    return selection && {...candidate,kind:'access',session:selection.digest,until:Math.min(selection.until,personal.until)};
  }
  if (candidate.verifiedAt===null) return null;
  const house=await householdSessionKey(request,env);
  if (!house) return null;
  const token=await presentedDigest(request.headers.get('cookie'),env.PROFILE_COOKIE_SECRET);
  const selection=token && await profileSelection(db,env,learner,request);
  if (token && selection) {
    const device=await db.prepare(`SELECT expires_at FROM speaking_owner_devices
      WHERE token_hash=? AND learner_id=? AND account_id=? AND profile_generation=? AND household_hash=? AND selection_digest=? AND revoked_at IS NULL AND expires_at>?`)
      .bind(token,learner,candidate.account,candidate.generation,await sha256Hex(house),selection.digest,now).first<{expires_at:number}>();
    if (device) return {...candidate,kind:'device',session:token,until:device.expires_at};
  }
  const legacy=await legacyPersonalProof(db,env,learner,request,now);
  return legacy?.account===candidate.account ? {...candidate,...legacy} : null;
}

export function profileProofGuard(learner:string,proof:Pick<Proof,'kind'|'session'>,now:number,legacyOnly=false):SqlGuard {
  if (proof.kind==='access') return {sql:speakingSelectionSql,params:[proof.session,learner,now]};
  const enrolled=`EXISTS(SELECT 1 FROM speaking_owner_enrollments e WHERE e.learner_id=d.learner_id
    AND e.account_id=d.account_id AND e.project_id=d.project_id AND e.enrolled_at IS NOT NULL`;
  if (proof.kind==='permit') return {sql:`EXISTS(SELECT 1 FROM speaking_owner_permits d WHERE d.permit_hash=? AND d.learner_id=?
    AND d.expires_at>? AND ${enrolled}) AND ${ownerPermitSourceSql('d')})`,params:[proof.session,learner,now,now]};
  const legacy=`${enrolled} AND e.generation=d.generation)`;
  const current=`EXISTS(SELECT 1 FROM speaking_profile_verifications v WHERE v.learner_id=d.learner_id AND v.account_id=d.account_id
    AND v.generation=d.profile_generation AND v.verified_at IS NOT NULL)
    AND EXISTS(SELECT 1 FROM speaking_declaration_contexts s WHERE s.context_digest=d.selection_digest
      AND s.profile_id=d.learner_id AND s.selected_until>?)`;
  return {sql:`EXISTS(SELECT 1 FROM speaking_owner_devices d WHERE d.token_hash=? AND d.learner_id=?
    AND d.revoked_at IS NULL AND d.expires_at>? AND (${legacy}${legacyOnly ? '' : ' OR '+current}))`,
    params:[proof.session,learner,now,...(legacyOnly ? [] : [now])]};
}

/** Persist a link only when the authenticated person owns the eligible account of this profile. */
export async function prepareProfileVerification(db:Db,learner:string,candidate:Candidate,selection:SqlGuard) {
  await db.prepare(`INSERT OR IGNORE INTO speaking_profile_verifications(learner_id,account_id)
    SELECT p.id,a.id FROM speaking_adult_accounts p JOIN speaking_verified_accounts a ON a.id=p.id
    WHERE p.id=? AND a.id=? AND a.email=? AND ${selection.sql}`)
    .bind(learner,candidate.account,candidate.recipient,...selection.params).first();
}

export function profileVerificationGuard(learner:string,candidate:Candidate):SqlGuard {
  return {sql:`EXISTS(SELECT 1 FROM speaking_profile_verifications v
    JOIN speaking_adult_accounts p ON p.id=v.learner_id JOIN speaking_verified_accounts a ON a.id=v.account_id
    WHERE v.learner_id=? AND a.id=? AND a.email=? AND v.generation=?)`,
    params:[learner,candidate.account,candidate.recipient,candidate.generation]};
}

export async function profileStartScope(env:ProfileBindings,learner:string,identity:ProfileIdentity,subject:string,revision:number) {
  return (await signValue(env.PROFILE_COOKIE_SECRET,
    JSON.stringify(['speaking-start',learner,identity.session,identity.generation,subject,revision]))).split('.').at(-1)!;
}

export function profileActorGuard(learner:string,identity:ProfileIdentity,now:number):SqlGuard {
  const linked=profileVerificationGuard(learner,identity);
  const proof=profileProofGuard(learner,identity,now);
  return {sql:`(${linked.sql} AND ${proof.sql} AND ?>?)`,params:[...linked.params,...proof.params,identity.until,now]};
}

export async function profileGrantGuard(learner:string,project:string,revision:number, allowShortAudioNotice=false) : Promise<SqlGuard> {
  const hashes = allowShortAudioNotice ? [await profileNoticeHash(), await shortAudioNoticeHash()] : [await profileNoticeHash()];
  return {sql:`EXISTS(SELECT 1 FROM speaking_profile_consents c JOIN speaking_profile_verifications v
    ON v.learner_id=c.learner_id AND v.account_id=c.account_id AND v.generation=c.generation
    JOIN speaking_adult_accounts p ON p.id=v.learner_id
    JOIN speaking_verified_accounts a ON a.id=v.account_id
    WHERE c.learner_id=? AND c.revision=? AND c.project_id=? AND c.notice_hash IN (${hashes.map(()=>'?').join(',')}) AND c.action='grant'
      AND v.verified_at IS NOT NULL AND c.revision=(SELECT max(x.revision) FROM speaking_profile_consents x WHERE x.learner_id=c.learner_id))`,
    params:[learner,revision,project,...hashes]};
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
  const guard=profileActorGuard(learner,identity,now);
  return !!await db.prepare(`INSERT INTO speaking_profile_consents
    (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at)
    SELECT learner_id,?+1,account_id,generation,?,?,'grant',? FROM speaking_profile_verifications
    WHERE learner_id=? AND verified_at IS NOT NULL AND ${guard.sql}
      AND ?=coalesce((SELECT max(revision) FROM speaking_profile_consents WHERE learner_id=?),0)
    RETURNING revision`).bind(revision,project,hash,now,learner,...guard.params,revision,learner).first();
}

export async function withdrawProfileSpeaking(db:Db,learner:string,account:string,generation:number,project:string,
  revision:number,guard:SqlGuard,revoke:boolean,now:number) {
  const row=await db.prepare(`INSERT INTO speaking_profile_consents
    (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at,revoke_verification)
    SELECT ?,?+1,?,?,?,?,'withdraw',?,? WHERE ${guard.sql}
      AND ?=coalesce((SELECT max(revision) FROM speaking_profile_consents WHERE learner_id=?),0)
    RETURNING revision`).bind(learner,revision,account,generation,project,await profileNoticeHash(),now,Number(revoke),
      ...guard.params,revision,learner).first<{revision:number}>();
  return row?.revision ?? null;
}
