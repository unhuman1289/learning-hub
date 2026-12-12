import type { EvidenceDb } from '../evidence/submit.ts';
import { ApiError } from '../api-error.ts';
import { berlinDay, nextBerlinCutoff } from '../daily-policy.ts';
import { randomId, sha256Hex } from '../hash.ts';
import { speakingScenario } from '../contracts/language-plan.ts';
import { journeyCallDeferred } from '../lesson-v2/journey.ts';
import { readSpeakingAssignment } from '../lesson-v2/language-assignments.ts';
import { localeForSpeaking, OWNER_SETUP_CODE, practiceTopic, speakingBlockMessage, speakingConsentVersion, type SpeakingBlock, type SpeakingDay, type SpeakingScenario, type StartSpeakingInput } from './contracts.ts';
import { notebookLanguageSql } from '../subjects/intent.ts';
import { speakingDeadlineMs } from './control.ts';
import { OWNER_STEP_UP_CODE, ownerEligible, ownerPilot, ownerPermitHash, ownerPermitActive, type OwnerBindings } from './owner.ts';
import { consentGuard, ownerConsentCurrent } from './owner-consent.ts';
import { ownerDeviceUntil } from './owner-device.ts';
import { audioConsentCurrent, audioFeedbackOn } from './audio-feedback.ts';

export type SpeakingBindings = OwnerBindings & {
  SPEAKING_AUDIO_FEEDBACK?:string;
  OPENAI_ENABLED?:string; OPENAI_API_KEY?:string; SPEAKING_ENABLED?:string;
  SPEAKING_PRIVACY_VERIFIED?:string; SPEAKING_ENDPOINT_ZDR_VERIFIED?:string;
  SPEAKING_PER_LEARNER?:string; SPEAKING_PER_DAY?:string;
  SPEAKING_ROOM?:unknown;
};

type Quota = {owner:number;total:number};
export type StoredCall = {
  id:string; learner_id:string; subject_id:string; assignment_id:string|null; request_id:string; request_hash:string; scenario:string;
  owner_permit_hash?:string|null; owner_project_id?:string|null; owner_key_hash?:string|null; evidence?:string|null; started_at:number; deadline_at:number; abandoned_at:number|null; consent_version:number; status:'open'|'closed'|'uncertain';
};

// Enable live traffic only after verifying household safeguards and ZDR for this endpoint and project.
export function speakingQuota(env:SpeakingBindings):Quota|null {
  if (env.SPEAKING_OWNER_PILOT==='true' || env.OPENAI_ENABLED!=='true' || env.SPEAKING_ENABLED!=='true' || !env.OPENAI_API_KEY ||
      env.SPEAKING_PRIVACY_VERIFIED!=='true' || env.SPEAKING_ENDPOINT_ZDR_VERIFIED!=='true') return null;
  const owner=Number(env.SPEAKING_PER_LEARNER), total=Number(env.SPEAKING_PER_DAY);
  if (!Number.isSafeInteger(owner) || !Number.isSafeInteger(total) || owner<1 || total<owner) return null;
  return {owner:Math.min(owner,5),total:Math.min(total,20)};
}

export function speakingReady(env:SpeakingBindings) {
  return !!env.SPEAKING_ROOM && !!speakingQuota(env);
}

/**
 * Who may use Speaking: everyone eligible on the household path, or, with that path off, only the configured
 * owner profile while it is still an eligible adult (lib/speaking/owner.ts). `owner` calls need a fresh step-up to start.
 */
export async function speakingAccess(db:EvidenceDb,env:SpeakingBindings,learner:string):Promise<{quota:Quota;owner:boolean;subject?:string}|null> {
  const household=speakingQuota(env);
  if (household) return {quota:household,owner:false};
  const pilot=ownerPilot(env);
  if (!pilot || learner!==pilot.profile || !await ownerEligible(db,pilot,env)) return null;
  // The owner pilot covers exactly one configured notebook.
  return {quota:pilot.quota,owner:true,subject:pilot.subject};
}

/**
 * Null unless this learner is on the owner-only path. Then: whether this browser holds a current permit, whether it is
 * signed in (and can renew one without a code), and whether Speaking is switched on in Settings (persisted consent).
 * `ready` means Start can go ahead: the page renews the permit itself when needed, before any microphone.
 */
export async function ownerCallState(db:EvidenceDb,env:SpeakingBindings,learner:string,cookies:string|null) {
  const pilot=ownerPilot(env);
  if (!pilot || speakingQuota(env) || learner!==pilot.profile || !await ownerEligible(db,pilot,env)) return null;
  const steppedUp=!!await ownerPermitHash(db,cookies,env.PROFILE_COOKIE_SECRET,pilot,learner);
  const signedIn=!!await ownerDeviceUntil(db,env.PROFILE_COOKIE_SECRET,pilot,learner,cookies);
  const consent=await ownerConsentCurrent(db,pilot);
  // The page keeps a short clip of the learner's microphone only when this is true at Start.
  const audioFeedback=consent && audioFeedbackOn(env,pilot) && await audioConsentCurrent(db,pilot);
  return {steppedUp,signedIn,consent,ready:consent && (steppedUp || signedIn),audioFeedback};
}

export async function currentOwnerPermit(db:EvidenceDb,env:SpeakingBindings,learner:string,cookies:string|null,now=Date.now()) {
  const pilot=ownerPilot(env);
  return pilot && learner===pilot.profile && await ownerEligible(db,pilot,env)
    ? ownerPermitHash(db,cookies,env.PROFILE_COOKIE_SECRET,pilot,learner,now) : null;
}

export async function callScopeAllowed(db:EvidenceDb,env:SpeakingBindings,call:StoredCall,permit:string|null|undefined,now:number) {
  const access=await speakingAccess(db,env,call.learner_id);
  if (!call.owner_permit_hash) return !!access && !access.owner;
  const pilot=ownerPilot(env);
  return !!access?.owner && !!pilot && permit===call.owner_permit_hash && call.owner_project_id===pilot.project &&
    !!await scopedCallCredential(env,call) && await ownerPermitActive(db,pilot,permit,now) && await ownerConsentCurrent(db,pilot);
}

/**
 * Reading or evaluating a finished call of one's own (no provider, no microphone). On the owner path it needs a
 * current permit of this browser for the pilot owner, not the exact permit that started the call, so the result is
 * still there after a permit renewal or on the person's other signed-in browser. Never for another profile.
 */
export async function callReadAllowed(db:EvidenceDb,env:SpeakingBindings,call:StoredCall,cookies:string|null,now=Date.now()) {
  if (!call.owner_permit_hash) return true;
  return !!await currentOwnerPermit(db,env,call.learner_id,cookies,now);
}

/** Cleanup may continue when the pilot kill switch is off, but never with a rotated key or other project. */
export async function scopedCallCredential(env:SpeakingBindings,call:StoredCall) {
  const key=env.OPENAI_API_KEY;
  return call.owner_permit_hash && key && call.owner_project_id &&
    call.owner_project_id===env.SPEAKING_OWNER_OPENAI_PROJECT && call.owner_key_hash===await sha256Hex(key) ? key : null;
}

const eligibleNotebookSql = (includePaused = false) => `SELECT ${notebookLanguageSql('s')} AS target_language FROM subjects s JOIN user u ON u.id=s.learner_id
  WHERE s.id=? AND s.learner_id=? AND s.status IN ('active'${includePaused ? ",'paused'" : ''})
    AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore' AND u.status='active'`;

export async function resolveSpeakingNotebook(db:EvidenceDb,learner:string,subjectId:string, options?: {includePaused?:boolean}) {
  const notebook=await db.prepare(eligibleNotebookSql(options?.includePaused)).bind(subjectId,learner).first<{target_language:string|null}>();
  const targetLanguage=notebook?.target_language;
  const locale=targetLanguage && localeForSpeaking(targetLanguage);
  if (!targetLanguage || !locale) throw new ApiError(404,'Sổ này chưa có cuộc gọi.');
  return {locale,targetLanguage};
}

export async function readySpeakingLocale(db:EvidenceDb,env:SpeakingBindings,learner:string,subjectId:string) {
  const access=env.SPEAKING_ROOM ? await speakingAccess(db,env,learner) : null;
  if (!access || (access.owner && access.subject!==subjectId)) return null;
  try { return (await resolveSpeakingNotebook(db,learner,subjectId)).locale; }
  catch (error) {
    if (error instanceof ApiError && error.status===404) return null;
    throw error;
  }
}

export function readCall(db:EvidenceDb,learner:string,id:string) {
  return db.prepare('SELECT * FROM speaking_calls WHERE id=? AND learner_id=?').bind(id,learner).first<StoredCall>();
}

export function findPendingSpeakingCall(db:EvidenceDb,learner:string) {
  return db.prepare("SELECT id FROM speaking_calls WHERE learner_id=? AND status IN ('open','uncertain') AND abandoned_at IS NULL")
    .bind(learner).first<{id:string}>();
}

export function findExpiredOpenCall(db:EvidenceDb,learner:string,now:number) {
  return db.prepare("SELECT id FROM speaking_calls WHERE learner_id=? AND status='open' AND deadline_at<=?")
    .bind(learner,now).first<{id:string}>();
}

function quotaUsage(db:EvidenceDb,learner:string,day:string) {
  return db.prepare(`SELECT count(*) AS total,count(*) FILTER(WHERE learner_id=?) AS owner
    FROM speaking_calls WHERE learning_day=?`).bind(learner,day).first<Quota>();
}


/** This learner's own allowance for today: the smaller of the per-learner cap and what the household total leaves. */
function allowance(quota:Quota,usage:Quota):SpeakingDay {
  return {used:usage.owner,limit:Math.min(quota.owner,usage.owner+Math.max(0,quota.total-usage.total))};
}

/** Null for a profile without Speaking access, so it learns nothing about anyone's use. */
export async function speakingDay(db:EvidenceDb,env:SpeakingBindings,learner:string,day:string):Promise<SpeakingDay|null> {
  const quota=env.SPEAKING_ROOM ? (await speakingAccess(db,env,learner))?.quota : null;
  const usage=quota && await quotaUsage(db,learner,day);
  return quota && usage ? {...allowance(quota,usage),resetAt:Date.parse(nextBerlinCutoff(day))} : null;
}

/** Why a new call cannot start now, or null when it can. Quota and an open call are told apart from "turned off". */
export async function speakingStartBlock(db:EvidenceDb,env:SpeakingBindings,learner:string,day:string):Promise<SpeakingBlock|null> {
  const quota=env.SPEAKING_ROOM ? (await speakingAccess(db,env,learner))?.quota : null;
  if (!quota) return {reason:'off'};
  if (await findPendingSpeakingCall(db,learner)) return {reason:'pending'};
  const usage=await quotaUsage(db,learner,day);
  if (!usage) return {reason:'off'};
  const today=allowance(quota,usage);
  return today.used<today.limit ? null : {reason:'quota',...today,resetAt:Date.parse(nextBerlinCutoff(day))};
}

export async function canStartSpeaking(db:EvidenceDb,env:SpeakingBindings,learner:string,day:string) {
  return !await speakingStartBlock(db,env,learner,day);
}

export async function canReconnectSpeaking(db:EvidenceDb,env:SpeakingBindings,call:StoredCall,now:number,permit?:string|null) {
  if (!await callScopeAllowed(db,env,call,permit,now)) return false;
  if (call.status!=='open' || call.abandoned_at!=null || call.deadline_at<=now || call.consent_version!==speakingConsentVersion) return false;
  const scenario=speakingScenario.safeParse(JSON.parse(call.scenario));
  return scenario.success && await readySpeakingLocale(db,env,call.learner_id,call.subject_id)===scenario.data.locale
    && (!call.assignment_id || !await journeyCallDeferred(db,call.learner_id,call.assignment_id));
}

export async function admitSpeakingCall(db:EvidenceDb,env:SpeakingBindings,learner:string,input:StartSpeakingInput,now:number,
  owner:{permit?:string|null}={}) {
  const access=await speakingAccess(db,env,learner);
  if (!access) throw new ApiError(503,'Cuộc gọi đang tạm tắt.');
  const {quota}=access;
  if (access.owner && input.subjectId!==access.subject) throw new ApiError(404,'Sổ này chưa có cuộc gọi.');
  if (input.consentVersion!==speakingConsentVersion) throw new ApiError(400,'Cần đồng ý với thông báo quyền riêng tư hiện tại.');
  const pilot=access.owner ? ownerPilot(env) : null;
  if (access.owner) {
    if (!pilot || !owner.permit || !await ownerPermitActive(db,pilot,owner.permit,now)) throw new ApiError(403,'Hãy xác minh lại bằng mã gửi qua email để mở cuộc gọi.',OWNER_STEP_UP_CODE);
    // Consent is what the person chose in Settings, read here and again inside the insert below; never a request flag.
    if (!await ownerConsentCurrent(db,pilot)) throw new ApiError(403,speakingBlockMessage({reason:'setup'}),OWNER_SETUP_CODE);
  }
  const consent=pilot ? await consentGuard(pilot) : {sql:'1',params:[]};
  const permit = access.owner ? owner.permit ?? null : null;
  const keyHash=pilot && env.OPENAI_API_KEY ? await sha256Hex(env.OPENAI_API_KEY) : null;
  const notebook=await resolveSpeakingNotebook(db,learner,input.subjectId);
  const requestHash=await sha256Hex(JSON.stringify([input.subjectId,input.assignmentId,input.consentVersion]));
  const findReplay=async()=>{
    const replay=await db.prepare('SELECT * FROM speaking_calls WHERE learner_id=? AND request_id=?')
      .bind(learner,input.requestId).first<StoredCall>();
    if (!replay) return null;
    if ((replay.owner_permit_hash ?? null)!==permit || (replay.owner_key_hash ?? null)!==keyHash || (permit && (!pilot || !await ownerPermitActive(db,pilot,permit,now))))
      throw new ApiError(403,'Quyền mở cuộc gọi đã thay đổi.',OWNER_STEP_UP_CODE);
    if (replay.abandoned_at!=null) throw new ApiError(409,'Lượt gọi cũ đã được bỏ theo dõi. Hãy bắt đầu lượt mới.');
    if (replay.request_hash!==requestHash) throw new ApiError(409,'Mã bắt đầu cuộc gọi đã dùng cho tình huống khác.');
    return {call:replay,created:false};
  };
  if (input.assignmentId && await journeyCallDeferred(db,learner,input.assignmentId))
    throw new ApiError(409,'Hãy đưa bước tùy chọn trở lại trước khi mở cuộc gọi.');
  const existing=await findReplay();
  if (existing) return existing;
  const day=berlinDay(new Date(now));
  const savedAssignment = input.assignmentId ? await readSpeakingAssignment(db,learner,input.assignmentId,day) : null;
  const scenario:SpeakingScenario|null = input.assignmentId
    ? savedAssignment?.subjectId===input.subjectId && !savedAssignment.completedAt
      ? speakingScenario.safeParse(savedAssignment.scenario).data ?? null : null
    : practiceTopic(notebook.locale);
  if (!scenario || scenario.locale!==notebook.locale) throw new ApiError(404,'Không tìm thấy bài Nói để bắt đầu.');
  const id=randomId('sp_');
  const row=await db.prepare(`INSERT OR IGNORE INTO speaking_calls
    (id,learner_id,subject_id,assignment_id,request_id,request_hash,scenario,consent_version,learning_day,started_at,deadline_at,status,owner_permit_hash,owner_project_id,owner_key_hash)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,'open',?,?,?
    WHERE EXISTS(${eligibleNotebookSql()} AND (${notebookLanguageSql('s')})=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM language_assignments a WHERE a.id=? AND a.learner_id=? AND a.subject_id=?
        AND a.skill='speak' AND a.completed_at IS NULL AND a.learning_day<=? AND a.scenario=?
        AND NOT EXISTS(SELECT 1 FROM language_journey_steps st WHERE st.assignment_id=a.id AND st.deferred_at IS NOT NULL)))
      AND (? IS NULL OR EXISTS(SELECT 1 FROM speaking_owner_permits WHERE learner_id=? AND permit_hash=? AND account_id=? AND project_id=? AND expires_at>?))
      AND ${consent.sql}
      AND (SELECT count(*) FROM speaking_calls WHERE learning_day=?)<?
      AND (SELECT count(*) FROM speaking_calls WHERE learning_day=? AND learner_id=?)<?
    RETURNING *`)
    .bind(id,learner,input.subjectId,input.assignmentId,input.requestId,requestHash,JSON.stringify(scenario),input.consentVersion,
      day,now,now+speakingDeadlineMs,permit,pilot?.project ?? null,keyHash,input.subjectId,learner,notebook.targetLanguage,
      input.assignmentId,input.assignmentId,learner,input.subjectId,day,JSON.stringify(scenario),
      permit,learner,permit,pilot?.account ?? null,pilot?.project ?? null,now,...consent.params,day,quota.total,day,learner,quota.owner).first<StoredCall>();
  if (row) return {call:row,created:true};
  const concurrent=await findReplay();
  if (concurrent) return concurrent;
  const pending=await findPendingSpeakingCall(db,learner);
  if (pending) throw new ApiError(409,speakingBlockMessage({reason:'pending'}));
  const usage=await quotaUsage(db,learner,day);
  const today=usage && allowance(quota,usage);
  // No reset clock time here: the server's clock zone is not the learner's (the page adds it from callBlocked.resetAt).
  if (today && today.used>=today.limit) throw new ApiError(429,speakingBlockMessage({reason:'quota',...today}));
  if (pilot && !await ownerConsentCurrent(db,pilot)) throw new ApiError(403,speakingBlockMessage({reason:'setup'}),OWNER_SETUP_CODE);
  throw new ApiError(409,'Sổ hoặc bài Nói vừa thay đổi. Hãy tải lại trang.');
}

export async function recordSpeakingTransportTrace(db:EvidenceDb,learner:string,id:string,traceId:string) {
  const saved=await db.prepare("UPDATE speaking_calls SET transport_trace_id=? WHERE id=? AND learner_id=? AND status='open' RETURNING id")
    .bind(traceId,id,learner).first<{id:string}>();
  return saved?.id===id;
}

/**
 * The room's terminal write. On a confirmed close it also keeps the call's participation evidence and delivery numbers
 * (no text, no audio) until the result is saved, so the result survives leaving the page or a timeout.
 */
export async function finishSpeakingControl(db:EvidenceDb,learner:string,id:string,status:'closed'|'uncertain',evidence?:string|null) {
  const saved=await db.prepare(`UPDATE speaking_calls SET status=CASE WHEN status='closed' THEN status ELSE ? END,
      evidence=CASE WHEN ?='closed' AND ? IS NOT NULL AND NOT EXISTS(SELECT 1 FROM speaking_history h WHERE h.id=speaking_calls.id) THEN ? ELSE evidence END
    WHERE id=? AND learner_id=? RETURNING id`)
    .bind(status,status,evidence ?? null,evidence ?? null,id,learner).first<{id:string}>();
  if (saved?.id!==id) throw new Error('D1 did not confirm the speaking control update');
}

/** Replaces the kept evidence of a closed call whose result is not saved yet (late playback or delivery report). */
export async function updateClosedEvidence(db:EvidenceDb,learner:string,id:string,evidence:string) {
  await db.prepare(`UPDATE speaking_calls SET evidence=? WHERE id=? AND learner_id=? AND status='closed'
    AND NOT EXISTS(SELECT 1 FROM speaking_history h WHERE h.id=speaking_calls.id) RETURNING id`).bind(evidence,id,learner).first();
}

/**
 * The learner's most recent call for this exercise (an assignment, or today's free practice in this notebook), so a
 * reopened page can show its result. Only the ID, the state and whether a result is saved: the content needs the
 * call route, which applies the owner permit.
 */
export async function latestSpeakingCall(db:EvidenceDb,learner:string,subjectId:string,assignmentId:string|null,day:string) {
  const row=await db.prepare(`SELECT c.id,c.status,EXISTS(SELECT 1 FROM speaking_history h WHERE h.id=c.id) AS saved
    FROM speaking_calls c WHERE c.learner_id=? AND c.subject_id=? AND c.abandoned_at IS NULL
      AND ${assignmentId ? 'c.assignment_id=?' : 'c.assignment_id IS NULL AND c.learning_day=?'}
    ORDER BY c.started_at DESC,c.id DESC LIMIT 1`).bind(learner,subjectId,assignmentId ?? day)
    .first<{id:string;status:StoredCall['status'];saved:number}>();
  return row ? {id:row.id,phase:row.status,saved:!!row.saved} : null;
}
