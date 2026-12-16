import { sha256Hex } from '../hash.ts';
import { householdSessionKey, type HouseholdBindings } from '../household.ts';
import { sameAccountPersonalGuard } from '../auth/same-account-personal.ts';
import { identityGuard, verifyEmail } from '../auth/learn-profile-email.ts';
import { ApiError } from '../api-error.ts';
import type { ResendBindings } from '../auth/email.ts';
import { deploymentPin, profileAccess, learnProfileBookSql, visibleLearnProfile, type BriefBindings } from './learn-profile-scope.ts';
import type { Db } from './service.ts';

type Viewer = { id: string; role?: string | null; profileMode?: boolean };
type Bindings = BriefBindings & HouseholdBindings & ResendBindings;
type Account = { email: string; created_at: number; updated_at: number };
const ownVerifiedAccount = `u.status='active' AND u.role IN ('admin','learner')
  AND l.role='adult' AND u.email_verified=1 AND u.email LIKE '_%@_%' AND u.email NOT LIKE '%@local.invalid'
  AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=u.id)`;

// Require a live same-account browser proof or a fresh Hồ sơ học email proof.
// A shared passphrase, management mode, legacy permit or audio consent never suffices.
async function resolveScope(db: Db, env: Bindings, req: Request, viewer: Viewer, owner: string, id: string, discovery: boolean) {
  if (viewer.id !== owner) return null;
  const raw = env.NOTEBOOK_LEARN_PROFILE_CHOICE;
  if (raw === undefined) return null;
  if (env.NOTEBOOK_LEARN_PROFILE_MANUAL !== undefined || env.NOTEBOOK_LEARN_PROFILE_AUTHOR !== undefined ||
      env.NOTEBOOK_LEARN_PROFILE_WEEKLY !== undefined || env.NOTEBOOK_LEARN_PROFILE !== undefined ||
      !viewer.profileMode || !['admin','learner'].includes(viewer.role ?? '') || env.HOUSEHOLD_GATE !== 'passphrase') return null;
  const fields = raw.split(':');
  const [deployment, commit, learner, account, mode, previous, epoch] = fields;
  if (fields.length !== 7 || learner !== owner || account !== owner || mode !== 'self-v1' ||
      !/^[a-f0-9]{32}$/.test(previous) ||
      !/^[a-f0-9]{32}$/.test(epoch) || previous === env.NOTEBOOK_LEARN_PROFILE_ACTIVATION) return null;
  const scoped: BriefBindings = {
    ENVIRONMENT:env.ENVIRONMENT, DEPLOYMENT_ID:env.DEPLOYMENT_ID, APP_COMMIT:env.APP_COMMIT,
    NOTEBOOK_LEARN_PROFILE_ACTIVATION:env.NOTEBOOK_LEARN_PROFILE_ACTIVATION,
    NOTEBOOK_LEARN_PROFILE_MANUAL:[deployment,commit,owner,id,epoch].join(':'),
  };
  if (!deploymentPin(scoped)) return null;
  const house = await householdSessionKey(req,env);
  if (!house) return null;
  // The account and the selected profile are the same row. The picker only
  // identifies which profile to challenge; mailbox possession unlocks the review.
  const current = await db.prepare(`SELECT u.email,u.created_at,u.updated_at FROM user u
    JOIN learner_settings l ON l.user_id=u.id WHERE u.id=? AND ${ownVerifiedAccount}`)
    .bind(owner).first<Account>();
  if (!current) return null;
  const accountVersion = await sha256Hex(JSON.stringify([owner,current.email,current.created_at,current.updated_at]));
  const proof = discovery ? null : (await sameAccountPersonalGuard(db,env,req,owner) ?? await identityGuard(env,req,accountVersion));
  if (!discovery && !proof) return null;
  const linked = `EXISTS(SELECT 1 FROM user u JOIN learner_settings l ON l.user_id=u.id
    WHERE u.id=s.learner_id AND u.email=? AND u.created_at=? AND u.updated_at=? AND ${ownVerifiedAccount})`;
  const choice = {
    previous, binding: await sha256Hex(JSON.stringify([raw,id,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION,accountVersion])),
    sql: proof ? `${linked} AND ${proof.sql}` : linked,
    params:[current.email,current.created_at,current.updated_at,...(proof?.params ?? [])],
  };
  return await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=?
    AND ${learnProfileBookSql('s',true)} AND ${choice.sql}`).bind(id,owner,...choice.params).first()
    ? { scoped: {...scoped, choice}, accountVersion } : null;
}

export async function ownerScope(db: Db, env: Bindings, req: Request, viewer: Viewer, owner: string, id: string) {
  if (env.NOTEBOOK_LEARN_PROFILE_CHOICE === undefined) return viewer.id === owner && viewer.role === 'learner' ? env : null;
  return (await resolveScope(db,env,req,viewer,owner,id,false))?.scoped ?? null;
}

export async function showOwnerProfile(db: Db, env: Bindings, req: Request, viewer: Viewer, book: { id: string; learner_id: string }) {
  const scoped = await ownerScope(db,env,req,viewer,book.learner_id,book.id);
  if (scoped) return visibleLearnProfile(db,scoped,viewer,book);
  // Only return a generic sign-in instruction, never state, forms or evidence.
  if (!env.NOTEBOOK_LEARN_PROFILE_CHOICE) return false;
  const discovery = await resolveScope(db,env,req,viewer,book.learner_id,book.id,true);
  return discovery && await visibleLearnProfile(db,discovery.scoped,viewer,book) ? 'verify' as const : false;
}

export async function confirmOwnerEmail(db: Db, env: Bindings, req: Request, viewer: Viewer, id: string,
  action: { send:true } | { code:string }) {
  const scope = await resolveScope(db,env,req,viewer,viewer.id,id,true);
  const pin = scope && deploymentPin(scope.scoped);
  if (!scope || !pin)
    throw new ApiError(404,'Không tìm thấy Hồ sơ học.');
  const access = profileAccess(scope.scoped,true);
  const guard = {
    sql: `EXISTS(SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${learnProfileBookSql('s',true)}
      AND ${access.sql} AND ?=(SELECT e.epoch FROM notebook_learn_epochs e
        WHERE e.subject_id=s.id AND e.generation>0 ORDER BY e.generation DESC LIMIT 1))`,
    params:[id,viewer.id,...access.bindings,pin.epoch],
  };
  if (!await db.prepare('SELECT 1 WHERE '+guard.sql).bind(...guard.params).first())
    throw new ApiError(404,'Không tìm thấy Hồ sơ học.');
  if ('send' in action && await sameAccountPersonalGuard(db,env,req,viewer.id))
    throw new ApiError(409,'Trình duyệt này đã xác minh. Hãy mở lại Hồ sơ học.');
  return verifyEmail(db,env,req,viewer.id,scope.accountVersion,id,guard,action);
}
