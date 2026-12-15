import { sha256Hex } from '../hash.ts';
import { householdSessionKey, type HouseholdBindings } from '../household.ts';
import { identityGuard, verifyEmail } from '../auth/learn-profile-email.ts';
import { ApiError } from '../api-error.ts';
import type { ResendBindings } from '../auth/email.ts';
import { deploymentPin, profileAccess, learnProfileBookSql, visibleLearnProfile, type BriefBindings } from './learn-profile-scope.ts';
import type { Db } from './service.ts';

type Viewer = { id: string; role?: string | null; profileMode?: boolean };
type Bindings = BriefBindings & HouseholdBindings & ResendBindings;

// Only the current Hồ sơ học email proof is identity evidence.
// A shared passphrase, management mode, legacy permit or audio consent never suffices.
async function resolveScope(db: Db, env: Bindings, req: Request, viewer: Viewer, owner: string, id: string, discovery: boolean): Promise<BriefBindings | null> {
  if (viewer.id !== owner) return null;
  const raw = env.NOTEBOOK_LEARN_PROFILE_CHOICE;
  if (raw === undefined) return viewer.role === 'learner' ? env : null;
  if (env.NOTEBOOK_LEARN_PROFILE_MANUAL !== undefined || env.NOTEBOOK_LEARN_PROFILE_AUTHOR !== undefined ||
      env.NOTEBOOK_LEARN_PROFILE_WEEKLY !== undefined || env.NOTEBOOK_LEARN_PROFILE !== undefined ||
      !viewer.profileMode || !['admin','learner'].includes(viewer.role ?? '') || env.HOUSEHOLD_GATE !== 'passphrase') return null;
  const fields = raw.split(':');
  const [deployment, commit, learner, account, generation, previous, epoch] = fields;
  if (fields.length !== 7 || learner !== owner || !/^[a-zA-Z0-9_-]{1,128}$/.test(account) ||
      !/^[1-9][0-9]{0,14}$/.test(generation) || !/^[a-f0-9]{32}$/.test(previous) ||
      !/^[a-f0-9]{32}$/.test(epoch) || previous === env.NOTEBOOK_LEARN_PROFILE_ACTIVATION) return null;
  const scoped: BriefBindings = {
    ENVIRONMENT:env.ENVIRONMENT, DEPLOYMENT_ID:env.DEPLOYMENT_ID, APP_COMMIT:env.APP_COMMIT,
    NOTEBOOK_LEARN_PROFILE_ACTIVATION:env.NOTEBOOK_LEARN_PROFILE_ACTIVATION,
    NOTEBOOK_LEARN_PROFILE_MANUAL:[deployment,commit,owner,id,epoch].join(':'),
  };
  if (!deploymentPin(scoped)) return null;
  const house = await householdSessionKey(req,env);
  if (!house) return null;
  const proof = discovery ? null : await identityGuard(env,req);
  if (!discovery && !proof) return null;
  const linked = `EXISTS(SELECT 1 FROM speaking_profile_verifications v
    JOIN speaking_adult_accounts p ON p.id=v.learner_id
    JOIN speaking_verified_accounts a ON a.id=v.account_id
    WHERE p.id=s.learner_id AND a.id=? AND v.generation=? AND v.verified_at IS NOT NULL)`;
  const choice = {
    previous, binding: await sha256Hex(JSON.stringify([raw,id,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION])),
    sql: proof ? `${linked} AND ${proof.sql}` : linked,
    params:[account,Number(generation),...(proof?.params ?? [])],
  };
  return await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=?
    AND ${learnProfileBookSql('s',true)} AND ${choice.sql}`).bind(id,owner,...choice.params).first()
    ? {...scoped, choice} : null;
}

export function ownerScope(db: Db, env: Bindings, req: Request, viewer: Viewer, owner: string, id: string) {
  return resolveScope(db,env,req,viewer,owner,id,false);
}

export async function showOwnerProfile(db: Db, env: Bindings, req: Request, viewer: Viewer, book: { id: string; learner_id: string }) {
  const scoped = await ownerScope(db,env,req,viewer,book.learner_id,book.id);
  if (scoped) return visibleLearnProfile(db,scoped,viewer,book);
  // Only return a generic sign-in instruction, never state, forms or evidence.
  if (!env.NOTEBOOK_LEARN_PROFILE_CHOICE) return false;
  const discovery = await resolveScope(db,env,req,viewer,book.learner_id,book.id,true);
  return discovery && await visibleLearnProfile(db,discovery,viewer,book) ? 'verify' as const : false;
}

export async function confirmOwnerEmail(db: Db, env: Bindings, req: Request, viewer: Viewer, id: string,
  action: { send:true } | { code:string }) {
  const scoped = await resolveScope(db,env,req,viewer,viewer.id,id,true);
  const pin = scoped && deploymentPin(scoped);
  if (!scoped?.choice || !pin || !env.NOTEBOOK_LEARN_PROFILE_CHOICE)
    throw new ApiError(404,'Không tìm thấy Hồ sơ học.');
  const access = profileAccess(scoped,true);
  const guard = {
    sql: `EXISTS(SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${learnProfileBookSql('s',true)}
      AND ${access.sql} AND ?=(SELECT e.epoch FROM notebook_learn_epochs e
        WHERE e.subject_id=s.id AND e.generation>0 ORDER BY e.generation DESC LIMIT 1))`,
    params:[id,viewer.id,...access.bindings,pin.epoch],
  };
  if (!await db.prepare('SELECT 1 WHERE '+guard.sql).bind(...guard.params).first())
    throw new ApiError(404,'Không tìm thấy Hồ sơ học.');
  return verifyEmail(db,env,req,env.NOTEBOOK_LEARN_PROFILE_CHOICE.split(':')[3],id,guard,action);
}
