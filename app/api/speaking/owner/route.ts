import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { parseSpeakingRequest, revokeBrowserSpeaking, speakRoom } from '../../../../lib/speaking/http';
import { clearLegacyOwnerCode, clearOwnerCode, consumeOwnerCode, maskEmail, ownerCodePending, sendOwnerCode } from '../../../../lib/speaking/owner-code';
import { currentProfileGrant, grantProfileSpeaking, legacyPersonalProof, prepareProfileVerification, profileActorGuard, profileCandidate,
  profileConsentRevision, profileIdentity, profileProofGuard, profileSelection, profileSpeakingConfig, profileSpeakingConfigured,
  profileVerificationGuard, withdrawProfileSpeaking } from '../../../../lib/speaking/profile-access';
import { householdSessionKey, signValue } from '../../../../lib/household';
import { sha256Hex } from '../../../../lib/hash';
import { clearOwnerStepUp, issueOwnerStepUp, ownerEligible, ownerPilot, OwnerScopeChanged } from '../../../../lib/speaking/owner';
import { clearOwnerDevice, issueProfileDevice, ownerEnrollment, renewedDeviceCookie, signInGuard, touchOwnerDevice } from '../../../../lib/speaking/owner-device';
import { ownerConsentCurrent } from '../../../../lib/speaking/owner-consent';
import { speakingSelectionSql } from '../../../../lib/speaking/self-declaration-context';

export const dynamic='force-dynamic';
const headers={'Cache-Control':'private, no-store'};
const notFound=()=>new ApiError(404,'Không tìm thấy.');
const identityRequired='Hồ sơ cần email đã liên kết và danh tính cá nhân để bật Bài Nói.';
const scopeChanged='Hồ sơ hoặc thiết lập vừa thay đổi. Hãy tải lại và thử lại.';
const scoped={scope:z.string().min(1).max(64),revision:z.int().nonnegative()};
const actions=z.union([
  z.strictObject({action:z.enum(['resume','withdraw-consent','withdraw-audio-consent','sign-out-everywhere'])}),
  z.strictObject({...scoped,action:z.enum(['send','withdraw','revoke'])}),
  z.strictObject({...scoped,action:z.literal('consent'),hash:z.string().regex(/^[a-f0-9]{64}$/)}),
  z.strictObject({...scoped,action:z.literal('verify'),code:z.string().regex(/^\d{6}$/),remember:z.boolean().optional()}),
]);

async function settings(request:Request) {
  const db=storage();
  const user=await getHubUser(db,request.headers);
  if (!user?.profileMode || user.role!=='learner') throw notFound();
  const learner=user.id;
  const identity=await profileIdentity(db,env,learner,request);
  const legacy=identity?.verifiedAt!=null ? null : await legacyPersonalProof(db,env,learner,request);
  const config=profileSpeakingConfig(env);
  const selection=await profileSelection(db,env,learner,request);
  const subject=identity ?? (await profileCandidate(db,env,learner,request))?.candidate;
  const proof=identity ?? legacy;
  const session=proof?.session ?? selection?.digest;
  const scope=session && (await signValue(env.PROFILE_COOKIE_SECRET,
    JSON.stringify([learner,subject?.account ?? legacy?.account,subject?.generation,session]))).split('.').at(-1);
  return {db,learner,identity,legacy,config,selection,subject,scope};
}

export async function GET(request:Request) {
  try {
    const {db,learner,identity,legacy,config,selection,subject,scope}=await settings(request);
    if (!profileSpeakingConfigured(env) && !legacy && identity?.verifiedAt==null) throw notFound();
    if (!scope || (!subject && !legacy))
      return Response.json({blocked:identityRequired,reselect:!!subject && !selection},{headers});
    const pending=config && selection && subject && identity?.verifiedAt==null && await ownerCodePending(db,env,
      {profile:learner,account:subject.account,subject:'',...config},request,Date.now(),
      {generation:subject.generation,selection:selection.digest});
    const revision=await profileConsentRevision(db,learner);
    const authenticated=identity?.verifiedAt!=null;
    const canWithdraw=(authenticated || !!legacy) && (!!await db.prepare(`SELECT action FROM speaking_profile_consents WHERE learner_id=?
        ORDER BY revision DESC LIMIT 1`).bind(learner).first<{action:string}>().then(row=>row?.action==='grant') ||
      !!await db.prepare(`SELECT action FROM speaking_owner_consents WHERE learner_id=?
        ORDER BY revision DESC LIMIT 1`).bind(learner).first<{action:string}>().then(row=>row?.action==='grant'));
    return Response.json({scope,revision,recipient:identity && maskEmail(identity.recipient),
      verified:authenticated,granted:authenticated && !!config && !!await currentProfileGrant(db,learner,config.project),
      canWithdraw,canRevoke:authenticated || !!legacy,
      canLock:!!legacy || (!!identity && identity.kind!=='access'),
      canRemember:!!config && !!selection && !!subject && !identity,
      codePending:!!pending,available:!!config && (!!identity || (!!selection && !!subject)),
      ...(legacy && !identity && {blockedActivation:identityRequired})},{headers});
  } catch (error) {
    return apiFailure(error,'Chưa đọc được cài đặt Bài Nói.',headers);
  }
}

export async function POST(request:Request) {
  try {
    const body=await parseSpeakingRequest(request,actions);
    const {db,learner,identity,legacy,config,selection,subject,scope}=await settings(request);
    const cookies=request.headers.get('cookie');
    const secure=new URL(request.url).protocol==='https:';
    if (body.action==='resume') {
      const pilot=ownerPilot(env);
      if (!pilot || learner!==pilot.profile || !await ownerEligible(db,pilot,env) || !await ownerEnrollment(db,pilot) ||
        !await ownerConsentCurrent(db,pilot)) throw notFound();
      const signIn=await touchOwnerDevice(db,env.PROFILE_COOKIE_SECRET,pilot,cookies);
      if (!signIn) throw new ApiError(403,identityRequired);
      const reply=new Headers(headers);
      reply.append('Set-Cookie',await issueOwnerStepUp(db,env.PROFILE_COOKIE_SECRET,pilot,secure,signInGuard(pilot,signIn)));
      const renewed=renewedDeviceCookie(cookies,secure);
      if (renewed) reply.append('Set-Cookie',renewed);
      return Response.json({steppedUp:true},{headers:reply});
    }
    const now=Date.now();
    if ('scope' in body && (!scope || body.scope!==scope)) throw new ApiError(409,scopeChanged);
    if (body.action==='withdraw' || body.action==='revoke' || body.action==='withdraw-consent' ||
      body.action==='withdraw-audio-consent' || body.action==='sign-out-everywhere') {
      const actor=identity?.verifiedAt!=null ? identity : legacy;
      if (!actor) throw new ApiError(403,identityRequired);
      const revoke=body.action==='revoke' || body.action==='sign-out-everywhere';
      const guard='generation' in actor ? profileActorGuard(learner,actor,now) : profileProofGuard(learner,actor,now,true);
      const revision='revision' in body ? body.revision : await profileConsentRevision(db,learner);
      const ended=await withdrawProfileSpeaking(db,learner,actor.account,'generation' in actor ? actor.generation : 0,
        config?.project ?? '',revision,guard,revoke,now);
      if (!ended) throw new ApiError(409,scopeChanged);
      const open=await db.prepare(`SELECT id FROM speaking_calls WHERE learner_id=? AND owner_permit_hash IS NOT NULL AND status='open'
        AND abandoned_at IS NULL AND (profile_revision IS NULL OR profile_revision<?)`).bind(learner,ended).first<{id:string}>();
      if (open) await speakRoom(learner,open.id,'end').catch(()=>undefined);
      const reply=new Headers(headers);
      if (revoke) {
        for (const clear of [clearOwnerStepUp,clearOwnerCode,clearLegacyOwnerCode,clearOwnerDevice])
          reply.append('Set-Cookie',clear(secure));
      }
      return Response.json({ok:true,consent:{granted:false},audioFeedback:{granted:false},
        ...(revoke && {steppedUp:false,remembered:false,enrolled:false})},{headers:reply});
    }
    const limiter=env.HOUSEHOLD_LIMITER;
    if (!config || !limiter) throw new ApiError(503,'Bài Nói đang tạm tắt.');
    if (!subject) throw new ApiError(403,identityRequired);
    if (!(await limiter.limit({key:'speaking-owner:'+subject.account})).success) throw new ApiError(429,'Thử lại sau ít phút.');
    if (body.action==='consent') {
      if (!identity || !body.hash || !await grantProfileSpeaking(db,learner,identity,config.project,body.revision,body.hash))
        throw new ApiError(409,scopeChanged);
      return Response.json({ok:true},{headers});
    }
    if (!('revision' in body) || !selection || identity?.verifiedAt!=null) throw new ApiError(409,scopeChanged);
    const selected={sql:speakingSelectionSql,params:[selection.digest,learner,now]};
    if (identity?.kind==='access') await prepareProfileVerification(db,learner,subject,selected);
    const link=profileVerificationGuard(learner,subject);
    const guard={sql:`(${link.sql} AND ${selected.sql})`,params:[...link.params,...selected.params]};
    const pilot={profile:learner,account:subject.account,subject:'',...config};
    const challenge={...subject,selection:selection.digest,guard};
    const reply=new Headers(headers);
    reply.append('Set-Cookie',clearLegacyOwnerCode(secure));
    if (body.action==='send') {
      const sent=await sendOwnerCode(db,env,pilot,request,now,fetch,challenge);
      if (sent.status==='held') throw new ApiError(429,'Vừa gửi mã hoặc hồ sơ vừa thay đổi. Hãy thử lại sau một phút.');
      if (sent.status==='failed') throw new ApiError(503,'Chưa gửi được mã. Thử lại sau ít phút.');
      reply.append('Set-Cookie',sent.cookie);
      return Response.json({ok:true},{headers:reply});
    }
    if (body.action!=='verify' || await consumeOwnerCode(db,env,pilot,request,body.code,now,challenge)===null) {
      await new Promise(resolve=>setTimeout(resolve,300));
      throw new ApiError(403,'Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.');
    }
    if (!identity) {
      const house=await householdSessionKey(request,env);
      const device=house && await issueProfileDevice(db,env.PROFILE_COOKIE_SECRET,{
        learner,account:subject.account,project:config.project,generation:subject.generation,
        householdHash:await sha256Hex(house),selection:selection.digest,guard,
      },secure,body.remember===true,now);
      if (!device) throw new ApiError(409,scopeChanged);
      reply.append('Set-Cookie',device);
    }
    reply.append('Set-Cookie',clearOwnerCode(secure));
    return Response.json({ok:true},{headers:reply});
  } catch (error) {
    return apiFailure(error instanceof OwnerScopeChanged ? new ApiError(409,scopeChanged) : error,
      'Chưa lưu được cài đặt Bài Nói.',headers);
  }
}

/** End only the current browser session and any in-flight proof tied to it. */
export async function DELETE(request:Request) {
  if (request.headers.get('origin')!==new URL(request.url).origin)
    return Response.json({error:'Nguồn yêu cầu không hợp lệ.'},{status:403,headers});
  try {
    await revokeBrowserSpeaking(storage(),request);
    const secure=new URL(request.url).protocol==='https:';
    const reply=new Headers(headers);
    for (const clear of [clearOwnerStepUp,clearOwnerCode,clearLegacyOwnerCode,clearOwnerDevice])
      reply.append('Set-Cookie',clear(secure));
    return Response.json({steppedUp:false,remembered:false},{headers:reply});
  } catch (error) {
    return apiFailure(error,'Chưa khóa được quyền mở cuộc gọi.',headers);
  }
}
