import type { PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { learnProfileActivationGuard, learnProfileAuthorPin, learnProfileBookSql, type BriefBindings } from '../subjects/learn-profile-scope.ts';
import {
  currentLearnProfileGuidance, learnProfileActiveEpoch, learnProfileActiveNonce, learnProfileFormPrefix, learnProfileNextStep, learnProfilePractice,
} from '../subjects/learn-profile.ts';
import { contextHash, type Job } from './context/common.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';

const practiceLabel = ' Cách luyện cho bước mới: ';

const eligibleJob = `j.kind='plan' AND j.purpose='request' AND j.trigger='on_demand' AND j.adaptive=1
  AND j.assignment_protocol=0 AND j.language_plan=0 AND j.lease_client_id=?
  AND EXISTS(SELECT 1 FROM learner_requests q WHERE q.id=j.ref_id AND q.job_id=j.id AND
    q.learner_id=j.learner_id AND q.created_by=j.learner_id AND q.subject_id=j.subject_id
    AND q.status='in_job' AND q.kind='extra_practice' AND q.urgency='now'
    AND json_extract(q.metadata,'$.mode')='learn' AND json_extract(q.metadata,'$.stepId') IS NULL
    AND json_extract(q.metadata,'$.focus') IS NULL AND json_extract(q.metadata,'$.sourceScope') IS NOT 'notebook')`;

const receiptQuery = (subject: string, owner: string) => `FROM subjects s JOIN roadmap_steps r ON r.id=(${learnProfileNextStep})
  JOIN notebook_learn_profiles p ON p.subject_id=s.id
  JOIN notebook_learn_guidance b ON b.subject_id=s.id AND ${currentLearnProfileGuidance}
  WHERE s.id=${subject} AND s.learner_id=${owner} AND ${learnProfileBookSql('s')}
  AND s.roadmap_replan=0 AND s.template='skill'
  AND s.source_scope IS NOT 'notebook' AND s.source_scope_review_pending=0
  AND p.epoch=? AND p.epoch=${learnProfileActiveEpoch}
  AND instr(p.consent_token, ? || ${learnProfileActiveNonce} || ':author:')=1`;

const jobReceiptQuery = `${receiptQuery('j.subject_id', 'j.learner_id')}
  AND b.token=(SELECT q.learn_profile_receipt FROM learner_requests q WHERE q.id=j.ref_id)`;

// Stamp only a currently approved receipt when accepting a new request.
// Retries and jobs restored from backups cannot acquire a later approval.
export function learnProfileRequestReceipt(env: BriefBindings, owner: string, subject: string) {
  const pin = learnProfileAuthorPin(env);
  if (!pin || owner !== pin.learnerId || subject !== pin.subjectId) return null;
  const activation = learnProfileActivationGuard(pin);
  return {
    sql: `SELECT b.token ${receiptQuery('?', '?')} AND ${activation.sql}`,
    bindings: [subject, owner, pin.epoch, learnProfileFormPrefix(env), ...activation.bindings],
  };
}

export type GuidedPlanSnapshot = PlanContext & { learnProfileReceipt?: string };

export async function guidedPlanSnapshot(db: EvidenceDb, env: BriefBindings, job: Job, context: PlanContext): Promise<GuidedPlanSnapshot> {
  const pin = learnProfileAuthorPin(env);
  const consentPrefix = learnProfileFormPrefix(env);
  const subject = context.subjects[0], decision = context.adaptive;
  if (!pin || job.subject_id !== pin.subjectId || job.learner_id !== pin.learnerId ||
      job.purpose !== 'request' || job.trigger !== 'on_demand' || job.assignment_protocol || job.language_plan ||
      context.subjects.length !== 1 || subject.subjectId !== pin.subjectId || context.roadmapProtocol !== 2 ||
      decision?.mode !== 'learn' || decision.stepRole !== 'intro' || decision.roadmapTask === 'replan' || !decision.step ||
      context.explorations.length !== 1 || context.explorations[0].requestId !== job.ref_id ||
      context.ownedSourceIds || context.knowledge?.notes.length || decision.listening?.min || context.errorRevisitTarget) return context;
  const activation = learnProfileActivationGuard(pin);
  const receipt = await db.prepare(`SELECT
    (SELECT json_object('token',b.token,'practice',b.practice) ${jobReceiptQuery} AND s.revision=? AND r.id=?) AS receipt
    FROM ai_jobs j WHERE j.id=? AND ${eligibleJob} AND ${activation.sql}`)
    .bind(pin.epoch, consentPrefix, subject.revision, decision.step.id, job.id, openAiLeaseClientId,
      ...activation.bindings).first<{receipt:string|null}>();
  const current = receipt?.receipt ? JSON.parse(receipt.receipt) as {token:string; practice:string} : null;
  if (!current || !Object.values(learnProfilePractice).some(practice => practice === current.practice)) return context;
  // The scoped author writes a text exercise. Decline the profile lane when
  // the existing decision requires listening or supplied source material.
  const guided = { ...context, tts: undefined, speechSourceVersion: undefined, learnProfileReceipt: current.token,
    planningGuidance: (context.planningGuidance ?? '') + practiceLabel + current.practice };
  return { ...guided, contextHash: await contextHash({ ...guided, contextHash: undefined }) };
}

// Used by the call reservation and the first write in the result batch, before
// any of the assignment statements advance the subject or roadmap revisions.
export function learnProfileAuthorGuard(job: Job, env: BriefBindings = {}) {
  if (job.kind !== 'plan' || !job.context_snapshot) return {sql:'1', bindings:[]};
  const snapshot = JSON.parse(job.context_snapshot) as GuidedPlanSnapshot;
  if (!Object.hasOwn(snapshot,'learnProfileReceipt')) return {sql:'1', bindings:[]};
  const pin = learnProfileAuthorPin(env);
  if (!pin || job.subject_id !== pin.subjectId || job.learner_id !== pin.learnerId) return {sql:'0', bindings:[]};
  const consentPrefix = learnProfileFormPrefix(env);
  const activation = learnProfileActivationGuard(pin);
  return {
    sql: `EXISTS(SELECT 1 FROM ai_jobs j WHERE j.id=ai_jobs.id AND ${eligibleJob}
      AND j.context_hash=? AND j.lease_token_sha256=? AND j.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND j.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND ${activation.sql}
      AND EXISTS(SELECT 1 ${jobReceiptQuery}
        AND b.token=json_extract(j.context_snapshot,'$.learnProfileReceipt')
        AND substr(json_extract(j.context_snapshot,'$.planningGuidance'),-length(? || b.practice))=? || b.practice
        AND s.revision=json_extract(j.context_snapshot,'$.subjects[0].revision')
        AND r.id=json_extract(j.context_snapshot,'$.adaptive.step.id')))`,
    bindings: [openAiLeaseClientId, job.context_hash, job.lease_token_sha256, ...activation.bindings,
      pin.epoch, consentPrefix, practiceLabel, practiceLabel],
  };
}
