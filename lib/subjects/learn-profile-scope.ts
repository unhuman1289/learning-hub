import type { Db } from './service.ts';
import type { SubjectRow } from './sql.ts';

export type BriefBindings = {
  ENVIRONMENT?: string; DEPLOYMENT_ID?: string; APP_COMMIT?: string; OPENAI_ENABLED?: string;
  NOTEBOOK_LEARN_PROFILE?: string; NOTEBOOK_LEARN_PROFILE_WEEKLY?: string; NOTEBOOK_LEARN_PROFILE_AUTHOR?: string;
  NOTEBOOK_LEARN_PROFILE_CHOICE?: string;
  // Request-local, constructed only after validating the personal browser session.
  choice?: { previous: string; binding: string; sql: string; params: (string | number)[] };
  NOTEBOOK_LEARN_PROFILE_MANUAL?: string;
  NOTEBOOK_LEARN_PROFILE_ACTIVATION?: string;
};
const activeAdult = (learner: string) => `EXISTS(SELECT 1 FROM user u JOIN learner_settings l ON l.user_id=u.id
  WHERE u.id=${learner} AND u.status='active' AND u.role='learner' AND l.role='adult')`;

function parsePin(raw: string | undefined) {
  const match = /^([a-zA-Z0-9_-]{1,128}):(sub_[a-f0-9]{20}):([a-zA-Z0-9_-]{1,80})$/.exec(raw ?? '');
  return match ? { learnerId: match[1], subjectId: match[2], epoch: match[3] } : null;
}

export function deploymentPin(env: BriefBindings) {
  if (env.NOTEBOOK_LEARN_PROFILE_CHOICE !== undefined) return null;
  const manual = env.NOTEBOOK_LEARN_PROFILE_MANUAL !== undefined;
  const { ENVIRONMENT: environment, DEPLOYMENT_ID: deployment, APP_COMMIT: commit,
    NOTEBOOK_LEARN_PROFILE_ACTIVATION: activation } = env;
  if ((environment !== 'production' && environment !== 'staging' && environment !== 'local') ||
      deployment !== `learning-hub-${environment}` || !commit || !/^[a-f0-9]{40}$/.test(commit) ||
      !activation || !/^[a-f0-9]{32}$/.test(activation) ||
      (manual ? env.NOTEBOOK_LEARN_PROFILE_AUTHOR !== undefined : env.OPENAI_ENABLED !== 'true')) return null;
  const prefix = `${deployment}:${commit}:`;
  const value = manual ? env.NOTEBOOK_LEARN_PROFILE_MANUAL : env.NOTEBOOK_LEARN_PROFILE_AUTHOR;
  const pin = value?.startsWith(prefix) ? parsePin(value.slice(prefix.length)) : null;
  return pin && { ...pin, deployment, commit, activation, manual };
}

export function learnProfileAuthorPin(env: BriefBindings) {
  const pin = deploymentPin(env);
  return pin?.manual ? null : pin;
}

export function learnProfileActivationGuard(pin: NonNullable<ReturnType<typeof learnProfileAuthorPin>> | null) {
  if (!pin) return { sql: '1', bindings: [] };
  return {
    sql: `EXISTS(SELECT 1 FROM notebook_learn_activations a WHERE a.sequence=(
      SELECT sequence FROM notebook_learn_activations WHERE deployment_id=? ORDER BY sequence DESC LIMIT 1)
      AND a.activation_id=? AND a.app_commit=? AND a.learner_id=? AND a.subject_id=? AND a.epoch=?)`,
    bindings: [pin.deployment, pin.activation, pin.commit, pin.learnerId, pin.subjectId, pin.epoch],
  };
}

export function learnProfilePin(env: BriefBindings) {
  if (env.NOTEBOOK_LEARN_PROFILE_CHOICE !== undefined) return null;
  if (env.NOTEBOOK_LEARN_PROFILE_MANUAL !== undefined) return deploymentPin(env);
  return learnProfileAuthorPin(env) ??
    (env.ENVIRONMENT === 'local' && env.OPENAI_ENABLED !== 'true' ? parsePin(env.NOTEBOOK_LEARN_PROFILE) : null);
}

export function pendingChoice(env: BriefBindings) {
  return {
    sql: `EXISTS(SELECT 1 FROM notebook_learn_activations a WHERE a.deployment_id=?
      AND a.sequence=(SELECT max(sequence) FROM notebook_learn_activations WHERE deployment_id=a.deployment_id)
      AND a.activation_id=? AND a.app_commit IS NULL)
      AND NOT EXISTS(SELECT 1 FROM notebook_learn_activations WHERE activation_id=?)`,
    bindings: [env.DEPLOYMENT_ID!, env.choice!.previous, env.NOTEBOOK_LEARN_PROFILE_ACTIVATION!],
  };
}

export function profileAccess(env: BriefBindings, allowChoice = false) {
  const active = learnProfileActivationGuard(deploymentPin(env));
  if (!env.choice) return active;
  const pending = allowChoice ? pendingChoice(env) : null;
  return {
    sql: `(${active.sql} AND EXISTS(SELECT 1 FROM notebook_learn_activations
      WHERE activation_id=? AND previous_id=?)${pending ? ' OR (' + pending.sql + ')' : ''}) AND ${env.choice.sql}`,
    bindings: [...active.bindings,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION!,env.choice.previous,...(pending?.bindings ?? []),...env.choice.params],
  };
}

export function learnProfileBookSql(s: string, choice = false) {
  return `${s}.created_by=${s}.learner_id AND ${s}.sensitivity='normal' AND ${s}.legacy_track IS NULL
    AND ${s}.system_kind IS NULL AND ${s}.status='active'
    AND ${choice ? `${s}.source_scope IS NOT 'notebook' AND ${s}.source_scope_review_pending=0` : activeAdult(`${s}.learner_id`)}`;
}

export async function visibleLearnProfile(db: Db, env: BriefBindings, viewer: { id: string; role?: string | null },
  subject: Pick<SubjectRow, 'id' | 'learner_id'>) {
  const pin = learnProfilePin(env);
  const deployed = deploymentPin(env);
  const activation = profileAccess(env,true);
  const ready = deployed?.manual ? `AND ?=(SELECT e.epoch FROM notebook_learn_epochs e
    WHERE e.subject_id=s.id AND e.generation>0 ORDER BY e.generation DESC LIMIT 1)` : '';
  return !!pin && (viewer.role === 'learner' || !!env.choice && viewer.role === 'admin') && viewer.id === pin.learnerId &&
    subject.learner_id === pin.learnerId && subject.id === pin.subjectId &&
    !!await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${learnProfileBookSql('s',!!env.choice)} AND ${activation.sql} ${ready}`)
      .bind(pin.subjectId, pin.learnerId, ...activation.bindings, ...(ready ? [pin.epoch] : [])).first();
}

export const learnProfileReceiptPrefix = 'learn-profile:';
