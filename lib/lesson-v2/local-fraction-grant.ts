import {ApiError} from '../api-error.ts';
import {sha256Hex} from '../hash.ts';
import type {Db} from '../subjects/service.ts';
import type {SqlGuard} from '../speaking/profile-access.ts';

import {localFractionConsentKey} from './local-fraction-consent-key.mjs';
export {localFractionConsentKey};
const path='$.'+localFractionConsentKey;
export type LocalFractionGrant={adult:string;learner:string;subject:string;activation:string};
const account=/^[a-zA-Z0-9_-]{1,128}$/;
const notebook=/^sub_[a-f0-9]{20}$/;

/** Operator creates this pin only after confirming authority for this exact child and notebook.
 * It is neither consent nor a guardian link, and grants no general profile permissions. */
export function localFractionGrant(raw:string|undefined):LocalFractionGrant|undefined {
  if (!raw || raw.length>512) return;
  let v;
  try {v=JSON.parse(raw);} catch {return;}
  if (!v || typeof v!=='object' || Object.keys(v).length!==4 ||
      typeof v.adult!=='string' || !account.test(v.adult) ||
      typeof v.learner!=='string' || !account.test(v.learner) || v.adult===v.learner ||
      typeof v.subject!=='string' || !notebook.test(v.subject) ||
      typeof v.activation!=='string' || !/^[a-f0-9]{32}$/.test(v.activation)) return;
  return {adult:v.adult,learner:v.learner,subject:v.subject,activation:v.activation};
}
const adminSql=`SELECT 1 FROM user u JOIN learner_settings cfg ON cfg.user_id=u.id AND cfg.role='adult'
  WHERE u.id=? AND u.status='active' AND u.role='admin'`;

export async function localFractionAuthority(db:Db,grant:LocalFractionGrant) {
  return !!await db.prepare(adminSql).bind(grant.adult).first();
}

async function consentRow(db:Db,grant:LocalFractionGrant) {
  const row=await db.prepare(`SELECT cfg.preferences -> '${path}' AS state,s.title
    FROM learner_settings cfg JOIN user adult ON adult.id=cfg.user_id AND adult.status='active' AND adult.role='admin'
    JOIN subjects s ON s.id=? AND s.learner_id=? WHERE cfg.user_id=? AND cfg.role='adult'`)
    .bind(grant.subject,grant.learner,grant.adult).first<{state:string|null;title:string}>();
  if (!row) return;
  const prior=row.state ? JSON.parse(row.state) : undefined;
  const same=prior?.subject===grant.subject && prior?.learner===grant.learner &&
    prior?.activation===grant.activation && typeof prior.revision==='string' && /^[a-f0-9-]{36}$/.test(prior.revision);
  return {...row,enabled:same && prior.enabled===true,
    revision:same ? prior.revision as string : await sha256Hex(JSON.stringify([grant.adult,grant.learner,grant.subject,grant.activation]))};
}

export async function localFractionConsentStatus(db:Db,grant:LocalFractionGrant) {
  const row=await consentRow(db,grant);
  return row ? {enabled:row.enabled,revision:row.revision,title:row.title} : undefined;
}
export async function hasLocalFractionConsent(db:Db,grant:LocalFractionGrant) {
  return !!(await consentRow(db,grant))?.enabled;
}

export async function changeLocalFractionConsent(db:Db,grant:LocalFractionGrant,enabled:boolean,expected:string,actor:SqlGuard) {
  const row=await consentRow(db,grant);
  if (!row) throw new ApiError(404,'Không tìm thấy sổ đã chọn.');
  if (row.revision!==expected) throw new ApiError(409,'Cài đặt đã đổi. Mở lại trước khi thử.');
  const revision=crypto.randomUUID();
  const updated=await db.prepare(`UPDATE learner_settings SET preferences=json_set(preferences,'${path}',json(?))
    WHERE user_id=? AND preferences -> '${path}' IS ? AND EXISTS(${adminSql})
      AND EXISTS(SELECT 1 FROM subjects s JOIN learner_settings child ON child.user_id=s.learner_id
        JOIN user u ON u.id=child.user_id
        WHERE s.id=? AND s.learner_id=? AND (?=0 OR (child.role='child' AND u.status='active' AND s.status='active')))
      AND (${actor.sql})`)
    .bind(JSON.stringify({subject:grant.subject,learner:grant.learner,activation:grant.activation,revision,enabled}),
      grant.adult,row.state,grant.adult,grant.subject,grant.learner,Number(enabled),...actor.params).run();
  if (!updated.meta.changes) throw new ApiError(409,'Cài đặt hoặc phiên xác minh đã đổi. Mở lại trước khi thử.');
  return {enabled,revision,title:row.title};
}
