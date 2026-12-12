import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { ApiError, apiFailure } from '../../../../lib/api-error';
import { parseSpeakingRequest, speakRoom } from '../../../../lib/speaking/http';
import { clearOwnerCode, consumeOwnerCode, maskEmail, ownerCodePending, sendOwnerCode } from '../../../../lib/speaking/owner-code';
import { grantProfileSpeaking, currentProfileGrant, prepareProfileVerification, profileConsentRevision, profileIdentity,
  profileSpeakingConfig, profileSpeakingConfigured, profileVerificationGuard } from '../../../../lib/speaking/profile-access';
import { profileNoticeHash } from '../../../../lib/speaking/profile-notice';
import { householdSessionKey, signValue } from '../../../../lib/household';
import { issueOwnerStepUp, ownerEligible, ownerPermitHash, ownerPilot } from '../../../../lib/speaking/owner';
import { ownerDeviceUntil, ownerEnrollment, renewedDeviceCookie, signInGuard, touchOwnerDevice } from '../../../../lib/speaking/owner-device';
import { ownerConsentCurrent } from '../../../../lib/speaking/owner-consent';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => new ApiError(404, 'Không tìm thấy.');
const identityRequired = 'Cần đăng nhập bằng tài khoản cá nhân đã liên kết với hồ sơ này để bật Bài Nói.';
const scopeChanged = 'Hồ sơ hoặc thiết lập vừa thay đổi. Hãy tải lại và thử lại.';
const actions = z.union([z.strictObject({action:z.literal('resume')}),z.strictObject({
  action:z.enum(['send','verify','consent','withdraw','revoke']),
  scope:z.string().min(1).max(64), revision:z.int().nonnegative(),
  code:z.string().regex(/^\d{6}$/).optional(), hash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
})]);

async function settings(request:Request) {
  const db=storage();
  const user=await getHubUser(db,request.headers);
  if (!user?.profileMode || user.role!=='learner') throw notFound();
  const personal=await profileIdentity(db,env,user.id,request);
  // A legacy personal browser may withdraw the old permission even with the feature switched off.
  const legacy=personal ? null : await db.prepare(`SELECT e.account_id,e.subject_id,e.project_id,v.generation,v.verified_at,a.email
    FROM speaking_owner_enrollments e JOIN speaking_profile_verifications v ON v.learner_id=e.learner_id AND v.account_id=e.account_id
    JOIN speaking_adult_accounts a ON a.id=e.account_id AND a.email_verified=1
    WHERE e.learner_id=? AND e.enrolled_at IS NOT NULL AND v.verified_at IS NOT NULL`).bind(user.id)
    .first<{account_id:string;subject_id:string;project_id:string;generation:number;verified_at:number;email:string}>();
  let identity=personal;
  if (legacy) {
    const pilot={profile:user.id,account:legacy.account_id,subject:legacy.subject_id,project:legacy.project_id,quota:{owner:0,total:0}};
    const cookies=request.headers.get('cookie');
    const session=await householdSessionKey(request,env);
    if (session && (await ownerPermitHash(db,cookies,env.PROFILE_COOKIE_SECRET,pilot,user.id) ||
        await ownerDeviceUntil(db,env.PROFILE_COOKIE_SECRET,pilot,user.id,cookies))) {
      identity={account:legacy.account_id,recipient:legacy.email,generation:legacy.generation,verifiedAt:legacy.verified_at,session,until:0};
    }
  }
  const config=profileSpeakingConfig(env);
  const scope=identity && (await signValue(env.PROFILE_COOKIE_SECRET,
    JSON.stringify([user.id,identity.account,identity.generation,identity.session]))).split('.').at(-1);
  return {db,learner:user.id,identity,personal,config,scope};
}

export async function GET(request:Request) {
  try {
    const {db,learner,identity,personal,config,scope}=await settings(request);
    if (!profileSpeakingConfigured(env) && !identity?.verifiedAt) throw notFound();
    if (!identity) return Response.json({blocked:identityRequired},{headers});
    const pending=config && !identity.verifiedAt && await ownerCodePending(db,env,
      {profile:learner,account:identity.account,subject:'',...config},request,Date.now(),identity.generation);
    const revision=await profileConsentRevision(db,learner);
    return Response.json({scope,revision,noticeHash:await profileNoticeHash(),recipient:maskEmail(identity.recipient),
      verified:identity.verifiedAt!==null,granted:!!config && !!await currentProfileGrant(db,learner,config.project),
      canWithdraw:!!await db.prepare(`SELECT action FROM speaking_profile_consents WHERE learner_id=?
        ORDER BY revision DESC LIMIT 1`).bind(learner).first<{action:string}>().then(row=>row?.action==='grant') ||
        !!await db.prepare(`SELECT action FROM speaking_owner_consents WHERE learner_id=?
        ORDER BY revision DESC LIMIT 1`).bind(learner).first<{action:string}>().then(row=>row?.action==='grant'),
      codePending:!!pending,available:!!config && !!personal,...(!personal && {blockedActivation:identityRequired})},{headers});
  } catch (error) {
    return apiFailure(error,'Chưa đọc được cài đặt Bài Nói.',headers);
  }
}

export async function POST(request:Request) {
  try {
    const body=await parseSpeakingRequest(request,actions);
    const {db,learner,identity,personal,config,scope}=await settings(request);
    if (body.action==='resume') {
      // Only a previously OTP-authenticated legacy browser may renew its existing limited permission.
      const pilot=ownerPilot(env);
      if (!pilot || learner!==pilot.profile || !await ownerEligible(db,pilot,env) || !await ownerEnrollment(db,pilot) ||
        !await ownerConsentCurrent(db,pilot)) throw notFound();
      const cookies=request.headers.get('cookie');
      const signIn=await touchOwnerDevice(db,env.PROFILE_COOKIE_SECRET,pilot,cookies);
      if (!signIn) throw new ApiError(403,identityRequired);
      const secure=new URL(request.url).protocol==='https:';
      const reply=new Headers(headers);
      reply.append('Set-Cookie',await issueOwnerStepUp(db,env.PROFILE_COOKIE_SECRET,pilot,secure,signInGuard(pilot,signIn)));
      const renewed=renewedDeviceCookie(cookies,secure);
      if (renewed) reply.append('Set-Cookie',renewed);
      return Response.json({steppedUp:true},{headers:reply});
    }
    if (!identity || !scope) throw new ApiError(403,identityRequired);
    if (body.scope!==scope) throw new ApiError(409,scopeChanged);
    const guard=profileVerificationGuard(learner,identity);
    const now=Date.now();
    if (body.action==='withdraw' || body.action==='revoke') {
      const current=`${guard.sql} AND ?=coalesce((SELECT max(revision) FROM speaking_profile_consents WHERE learner_id=?),0)`;
      const args=[...guard.params,body.revision,learner];
      // The final statement raises the generation. Previous statements see the same scope in this atomic batch.
      const writes=[
        db.prepare(`INSERT INTO speaking_owner_consents
          (learner_id,revision,account_id,subject_id,project_id,purpose,notice_version,notice_hash,action,reason,acted_at)
          SELECT c.learner_id,c.revision+1,c.account_id,c.subject_id,c.project_id,c.purpose,c.notice_version,c.notice_hash,'withdraw','person',?
          FROM speaking_owner_consents c WHERE c.learner_id=? AND c.action='grant'
            AND c.revision=(SELECT max(revision) FROM speaking_owner_consents WHERE learner_id=c.learner_id) AND ${current}`).bind(now,learner,...args),
        db.prepare(`UPDATE speaking_owner_codes SET state='failed' WHERE learner_id=? AND state IN ('sending','sent') AND ${current}`).bind(learner,...args),
      ];
      if (body.action==='revoke') {
        writes.push(db.prepare(`UPDATE speaking_owner_enrollments SET generation=generation+1,enrolled_at=NULL,updated_at=?
          WHERE learner_id=? AND ${current}`).bind(now,learner,...args),
          db.prepare(`DELETE FROM speaking_owner_permits WHERE learner_id=? AND ${current}`).bind(learner,...args),
          db.prepare(`UPDATE speaking_owner_devices SET revoked_at=? WHERE learner_id=? AND revoked_at IS NULL AND ${current}`).bind(now,learner,...args));
      }
      writes.push(db.prepare(`INSERT INTO speaking_profile_consents
        (learner_id,revision,account_id,generation,project_id,notice_hash,action,acted_at)
        SELECT learner_id,?+1,account_id,generation,?,?,'withdraw',? FROM speaking_profile_verifications
        WHERE learner_id=? AND ${current}`).bind(body.revision,config?.project ?? '',await profileNoticeHash(),now,learner,...args));
      if (body.action==='revoke') {
        writes.push(db.prepare(`UPDATE speaking_profile_verifications SET generation=generation+1,verified_at=NULL
          WHERE learner_id=? AND ${guard.sql} AND EXISTS(SELECT 1 FROM speaking_profile_consents
            WHERE learner_id=? AND revision=? AND action='withdraw' AND acted_at=?)`)
          .bind(learner,...guard.params,learner,body.revision+1,now));
      }
      const result=await db.batch(writes);
      if (result.at(-1)?.meta.changes!==1) throw new ApiError(409,scopeChanged);
      const open=await db.prepare("SELECT id FROM speaking_calls WHERE learner_id=? AND owner_permit_hash IS NOT NULL AND status='open' AND abandoned_at IS NULL")
        .bind(learner).first<{id:string}>();
      if (open) await speakRoom(learner,open.id,'end').catch(()=>undefined);
      return Response.json({ok:true},{headers});
    }
    if (!personal) throw new ApiError(403,identityRequired);
    const limiter=env.HOUSEHOLD_LIMITER;
    if (!config || !limiter) throw new ApiError(503,'Bài Nói đang tạm tắt.');
    if (!(await limiter.limit({key:'speaking-owner:'+identity.account})).success) throw new ApiError(429,'Thử lại sau ít phút.');
    if (body.action==='consent') {
      if (!body.hash || !await grantProfileSpeaking(db,learner,identity,config.project,body.revision,body.hash))
        throw new ApiError(409,scopeChanged);
      return Response.json({ok:true},{headers});
    }
    if (identity.verifiedAt!==null || !await prepareProfileVerification(db,learner,identity)) throw new ApiError(409,scopeChanged);
    const pilot={profile:learner,account:identity.account,subject:'',...config};
    if (body.action==='send') {
      const sent=await sendOwnerCode(db,env,pilot,request,now,fetch,{...identity,guard});
      if (sent.status==='held') throw new ApiError(429,'Vừa gửi mã. Hãy đợi một phút rồi gửi lại.');
      if (sent.status==='failed') throw new ApiError(503,'Chưa gửi được mã. Thử lại sau ít phút.');
      return Response.json({ok:true},{headers:{...headers,'Set-Cookie':sent.cookie}});
    }
    if (!body.code || await consumeOwnerCode(db,env,pilot,request,body.code,now,{...identity,guard})===null) {
      await new Promise(resolve=>setTimeout(resolve,300));
      throw new ApiError(403,'Mã chưa đúng, đã dùng hoặc đã hết hạn. Có thể gửi mã mới.');
    }
    return Response.json({ok:true},{headers:{...headers,'Set-Cookie':clearOwnerCode(new URL(request.url).protocol==='https:')}});
  } catch (error) {
    return apiFailure(error,'Chưa lưu được cài đặt Bài Nói.',headers);
  }
}
