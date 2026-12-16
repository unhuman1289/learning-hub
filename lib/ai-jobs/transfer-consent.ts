import { sha256Hex } from '../hash.ts';
import { ApiError } from '../api-error.ts';
import type { Db } from '../subjects/service.ts';
import { reviewedRevisitScope, type RevisitScope } from './error-revisit-cases.ts';
import { sameAccountPersonalGuard } from '../auth/same-account-personal.ts';
import type { ProfileBindings, SqlGuard } from '../speaking/profile-access.ts';
import { isTransferPilot } from './transfer-pilot-cases.ts';

export const transferPreference = 'independentTransferConsent';
const path = '$.' + transferPreference;

export type TransferPilotBindings = {
  ENVIRONMENT?: string;
  INDEPENDENT_TRANSFER_PILOT?: string;
  INDEPENDENT_TRANSFER_OWNER_ID?: string;
  INDEPENDENT_TRANSFER_SUBJECT_ID?: string;
  INDEPENDENT_TRANSFER_ACTIVATION?: string;
};

export function transferPilotPin(env: TransferPilotBindings | undefined, ownerId: string, subjectId: string | null) {
  const activation = env?.INDEPENDENT_TRANSFER_ACTIVATION;
  if ((env?.ENVIRONMENT === 'local' || env?.ENVIRONMENT === 'staging' || env?.ENVIRONMENT === 'production') &&
      env.INDEPENDENT_TRANSFER_PILOT === 'true' && !!subjectId &&
      env.INDEPENDENT_TRANSFER_OWNER_ID === ownerId && env.INDEPENDENT_TRANSFER_SUBJECT_ID === subjectId &&
      activation && /^[a-f0-9]{32}$/.test(activation)) return {ownerId, subjectId, activation};
}

type Pin = NonNullable<ReturnType<typeof transferPilotPin>>;
export type TransferConsent = Pin & {revision: string};
type ConsentRow = RevisitScope & {state: string | null};

/** The SQL fence is shared by the settings write and the atomic assignment batch. */
const eligible = `
  FROM subjects s JOIN user u ON u.id=s.learner_id
  JOIN learner_settings cfg ON cfg.user_id=s.learner_id
  WHERE s.learner_id=? AND s.id=? AND s.created_by=s.learner_id
    AND s.status='active' AND s.legacy_track IS NULL AND s.system_kind IS NULL
    AND s.template='skill' AND s.sensitivity='normal' AND coalesce(s.source_scope,'supplemental')='supplemental'
    AND coalesce(s.source_scope_review_pending,0)=0
    AND u.status='active' AND u.role IN ('admin','learner') AND cfg.role='adult'
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=u.id)`;

async function consentRow(db: Db, pin: Pin) {
  const row = await db.prepare(`SELECT s.learning_purpose,s.target_language,s.framework,s.instructions,s.level,s.curriculum,
    s.sensitivity,cfg.preferences -> '${path}' AS state ${eligible}`)
    .bind(pin.ownerId,pin.subjectId).first<ConsentRow>();
  if (!row || !isTransferPilot(reviewedRevisitScope(row,'domain'))) return;
  const stored = row.state && JSON.parse(row.state);
  const current = stored?.subjectId===pin.subjectId && stored?.activation===pin.activation &&
    typeof stored.revision==='string' && /^[a-f0-9-]{36}$/.test(stored.revision);
  return {row, enabled: current && stored.enabled===true, revision: current ? stored.revision as string : await sha256Hex(JSON.stringify([pin.ownerId,pin.subjectId,pin.activation]))};
}

export async function readTransferPilotStatus(db: Db, pin: Pin) {
  const current = await consentRow(db,pin);
  if (current) return {enabled:current.enabled, revision:current.revision};
}

export async function readTransferConsent(db: Db, pin: Pin | undefined): Promise<TransferConsent | undefined> {
  if (!pin) return;
  const current = await consentRow(db,pin);
  if (current?.enabled) return {...pin, revision:current.revision};
}

/** In household mode, selecting a profile grants navigation only. Reuse an existing verified personal session. */
export async function transferPersonalActor(db: Db, env: ProfileBindings, ownerId: string, request: Request,
  profileMode: boolean | undefined): Promise<SqlGuard | null> {
  if (!profileMode) return {sql:'1',params:[]}; // getHubUser already verified the personal Hub account session.
  return sameAccountPersonalGuard(db,env,request,ownerId);
}

export const liveTransferConsentSql = `SELECT 1 ${eligible}
  AND json_extract(cfg.preferences,'${path}.subjectId')=s.id
  AND json_extract(cfg.preferences,'${path}.activation')=?
  AND json_extract(cfg.preferences,'${path}.revision')=?
  AND json_type(cfg.preferences,'${path}.enabled')='true'`;
export const consentParams = ({ownerId,subjectId,activation,revision}:TransferConsent) =>
  [ownerId,subjectId,activation,revision];

export async function saveTransferPilotStatus(db: Db, pin: Pin, expected: string, enabled: boolean, actor: SqlGuard) {
  const current = await consentRow(db,pin);
  if (!current) throw new ApiError(404,'Không tìm thấy sổ.');
  const stale = () => new ApiError(409,'Cài đặt đã đổi. Mở lại sổ rồi thử lại.');
  if (expected !== current.revision) throw stale();
  if (enabled === current.enabled) return {enabled,revision:expected};
  const revision = crypto.randomUUID();
  const {row} = current;
  const updated = await db.prepare(`UPDATE learner_settings SET preferences=json_set(preferences,'${path}',json(?))
    WHERE user_id=? AND EXISTS(SELECT 1 ${eligible}
      AND cfg.preferences -> '${path}' IS ?
      AND s.learning_purpose IS ? AND s.target_language IS ? AND s.framework IS ?
      AND s.instructions IS ? AND s.level IS ? AND s.curriculum IS ? AND (${actor.sql}))`)
    .bind(JSON.stringify({subjectId:pin.subjectId,activation:pin.activation,revision,enabled}),pin.ownerId,
      pin.ownerId,pin.subjectId,row.state,row.learning_purpose,row.target_language,row.framework,row.instructions,row.level,row.curriculum,...actor.params).run();
  if (!updated.meta.changes) throw stale();
  return {enabled,revision};
}
