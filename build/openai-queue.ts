import {prepareFreshGoalAudio} from './openai-goal-fresh-audio.ts';
import { heldListeningAuthoringSql, holdsListeningLease, isMeasuredListeningLease, markExtendedListeningLease, measuredListeningAuthoring } from '../lib/audio/listening-authoring.ts';
import { assertManagedListeningCurrent, managedListeningAssessmentGuard, managedListeningCapability, managedListeningGuard } from '../lib/ai-jobs/managed-listening.ts';
import { assertWeeklyPracticeCurrent,retireLegacyWeeklyPracticeLease,WeeklyPracticeChanged,weeklyPracticeStatement } from '../lib/ai-jobs/weekly-profile.ts';
import { learnProfileAuthorGuard, type GuidedPlanSnapshot } from '../lib/ai-jobs/learn-profile-author.ts';
import { assertTransferRevisitCurrent } from '../lib/ai-jobs/error-revisit.ts';
import { assertManagedExtraCurrent, assertManagedWrittenCurrent, managedExtraGuard, managedWrittenGuard } from '../lib/ai-jobs/managed-engine.ts';
import { consentParams, liveTransferConsentSql } from '../lib/ai-jobs/transfer-consent.ts';
import { isFixedGoalListenError } from '../lib/ai-jobs/fixed-goal-listen.ts';
import { dailyJobCap } from '../lib/ai-jobs/queue.ts';
import { groupedCapacityAvailableSql, groupedCapacityPendingSql, isLegacyDailyGroup, splitLegacyDaily } from '../lib/ai-jobs/legacy-daily-sources.ts';
import { sourceScopeCapability } from '../lib/subjects/source-scope.ts';
import { assertJobKnowledgeScope, jobKnowledgeAllowedSql, planSourcesAllowedSql } from '../lib/knowledge/service.ts';
import { Buffer } from 'node:buffer';
import { consumeCalibration, recoverCalibrationJobs } from './calibration-queue.ts';
import { answerTutor } from '../lib/tutor/openai.ts';
import { QueueAudioError, speechJobLimit, uploadOpenAiPlanAudio } from './openai-tts.ts';
import { uploadAudio } from '../lib/audio/upload.ts';
import { listeningSpeech, openAiGermanVoices, openAiLanguageVoices, openAiRealtimeLanguageVoices } from '../lib/audio/openai-voices.ts';
import { openAiEngine } from '../lib/ai/openai.mjs';
import { contractFor, processJob } from '../lib/ai/job.mjs';
import { applyResult } from '../lib/ai-jobs/result.ts';
import { assertDailyContext, dailyContextGuard, DailyContextChanged, dailyContextChangedMessage, finishStaleDailyLease } from '../lib/ai-jobs/daily-context.ts';
import { ApiError } from '../lib/api-error.ts';
import { failLeasedJob, heartbeat, leasedJob, leaseJobs, readJob } from '../lib/ai-jobs/lease.ts';
import { languageJourneyCapability, languageScenarioCapability, languagePlanCapability } from '../lib/contracts/language-plan.ts';
import { goalAssignmentCapability } from '../lib/contracts/goal-assignment.ts';
import { goalListenCapability } from '../lib/audio/goal-listen-policy.ts';
import { issueGoalListen, seedDefaultGoalListening, seedFixedGermanListening } from '../lib/ai-jobs/goal-listen.ts';
import { isDailyReplacement, isMarkedDailyReplacement, isTimeoutReplacement, openAiPlanTimeout, ordinaryReplacementRef, ordinaryTimeoutBookSql } from '../lib/ai-jobs/daily-timeout.ts';
import { goalDailyRolloutActive, goalWriterForBook } from '../lib/ai-jobs/goal-policy.ts';
import { goalDailyParentKeySql, goalKnowledgeDailySql, goalTimeoutDiagnostic, goalPreSendDiagnostic, goalPersistenceReserveMs, goalProviderMinMs, isGoalTimeoutChild, unmarkedGoalTimeoutChildSql } from '../lib/ai-jobs/goal-timeout.ts';
import { isClassifiedOpening, notebookIntentCapability, openAiCallLimitSql } from '../lib/subjects/intent.ts';
import { aiSubjectEnabled, aiSubjects, queuePlanSubject } from '../lib/ai-controls.ts';
import type { AutomationClient } from '../lib/auth/automation';
import { runAssessmentHandoffTick, openAiLeaseClientId } from '../lib/ai-jobs/assessment-recovery.ts';

const client: AutomationClient = {
  id: openAiLeaseClientId,
  keySha256: '',
  accessClientId: '',
  scopes: ['jobs:plan', 'jobs:assess', 'attachments:read'],
  purposes: ['initial', 'daily', 'request', 'submission', 'recheck'],
  triggers: ['on_demand', 'scheduled', 'deferred'],
};

const contentEvents = new Set(['contract_error', 'listening_contract_error', 'plan_validation_error', 'local_duplicates', 'audio_validation_error', 'dry_run_422']);
const queueWallTimeMs = 15 * 60_000;
const audioPersistenceReserveMs = 30_000;
const goalProviderMaxMs = 300_000;
const goalWindowError = 'OpenAI Goal time budget exhausted';

function openAiFailureDetail(reason: string) {
  return reason.match(/OpenAI (?:HTTP \d{3}(?: \([a-z_]+\))?|schema preparation failed|request timed out|request transport failed|response headers arrived late|response body timed out|response body transport failed|Goal time budget exhausted|response status: (?:failed|incomplete|cancelled|queued|in_progress|unknown)(?: \((?:max_output_tokens|content_filter)\))?|declined this response|response was not valid JSON)/)?.[0];
}

function planFieldNames(node: unknown, fields: Set<string>) {
  if (!node || typeof node !== 'object') return fields;
  if ('properties' in node && node.properties && typeof node.properties === 'object')
    for (const field of Object.keys(node.properties)) fields.add(field);
  for (const child of Object.values(node)) planFieldNames(child, fields);
  return fields;
}

let planFields: Set<string> | undefined;
let assessFields: Set<string> | undefined;
function contentIssues(issues: unknown[] = []) {
  planFields ??= planFieldNames(contractFor('plan').json, new Set());
  const fields = planFields;
  return issues.slice(0, 10).map(issue => {
    const [code, path] = typeof issue === 'string' ? issue.split(' ', 2)
      : issue && typeof issue === 'object' && 'code' in issue && 'path' in issue ? [issue.code, issue.path] : [];
    const safeCode = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'validation_failed';
    const safePath = typeof path === 'string' && path.startsWith('/')
      ? '/' + path.slice(1).split('/').slice(0, 16).map(part => fields.has(part) || /^[0-9]{1,3}$/.test(part) ? part : '*').join('/')
      : undefined;
    // Only use messages from the local plan validators, which omit input values.
    const message = typeof issue === 'object' && issue && 'message' in issue && typeof issue.message === 'string'
      ? issue.message.slice(0, 160) : undefined;
    return { code: safeCode, ...(safePath ? { path: safePath } : {}), ...(message ? { message } : {}) };
  });
}

/** Persist only known validator codes and schema paths, never model text. */
export function assessIssue(entry: {event:string; errors?:unknown[]}) {
  if (entry.event === 'engine_error') return 'engine_error';
  if (!['contract_error', 'dry_run_422'].includes(entry.event)) return null;
  assessFields ??= planFieldNames(contractFor('assess').json, new Set());
  const raw = entry.errors?.[0];
  const [code, path] = typeof raw === 'string' ? raw.split(' ', 2)
    : raw && typeof raw === 'object' && 'code' in raw && 'path' in raw ? [raw.code, raw.path] : [];
  const safeCode = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'validation_failed';
  const safePath = typeof path === 'string' && path.startsWith('/')
    ? '/' + path.slice(1).split('/').slice(0, 16).map(part => assessFields!.has(part) || /^[0-9]{1,3}$/.test(part) ? part : '*').join('/') : '';
  return `${entry.event}:${safeCode}${safePath ? ' ' + safePath : ''}`;
}

// A terminated Worker cannot execute a catch block. The scheduled sweep fences
// expired leases with exhausted model budgets before attempting redispatch.
export async function failExpiredOpenAiJobs(db: NonNullable<Cloudflare.Env['DB']>, now = new Date()) {
  const stamp = now.toISOString();
  const available = measuredListeningAuthoring ? '1' : `NOT (${heldListeningAuthoringSql})`;
  await db.batch([
    db.prepare(`UPDATE disputes SET status='needs_human' WHERE status='rechecking' AND EXISTS (
      SELECT 1 FROM ai_jobs j WHERE j.ref_id=disputes.id AND j.learner_id=disputes.learner_id
        AND j.purpose='recheck' AND j.status='leased' AND j.lease_client_id=?
        AND j.lease_expires_at<=? AND j.openai_calls>=2 AND j.apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=j.id))`)
      .bind(client.id, stamp),
    db.prepare(`UPDATE ai_jobs SET status='failed',error='Không hoàn tất được công việc sau khi gọi AI.',
      finished_at=?,updated_at=?,lease_token_sha256=NULL,lease_expires_at=NULL
      WHERE status='leased' AND lease_client_id=? AND lease_expires_at<=?
        AND ${available} AND openai_calls>=${openAiCallLimitSql('ai_jobs')} AND apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)`)
      .bind(stamp, stamp, client.id, stamp),
    db.prepare(`UPDATE ai_jobs SET status='expired',finished_at=?,updated_at=?
      WHERE status='queued' AND expires_at<=? AND ${available} AND ${groupedCapacityPendingSql}`)
      .bind(stamp,stamp,stamp),
  ]);
}

export async function consumeOpenAi(batch: MessageBatch<{ jobId?: string; tutorTurnId?: string; calibrationJobId?: string }>, env: Cloudflare.Env, getPrompt: (kind: string, purpose: string) => string, fetcher = fetch, tutorPrompt = '') {
  const invocationDeadline = Date.now() + queueWallTimeMs;
  const { DB: db, OPENAI_API_KEY: apiKey, UPLOADS: bucket } = env;
  for (const message of batch.messages) {
    const calibrationId = message.body?.calibrationJobId;
    if (calibrationId && /^cal_[0-9a-f-]{36}$/.test(calibrationId)) {
      if (!db) { message.retry({delaySeconds:60}); continue; }
      try {
        const status = await consumeCalibration(db, env, calibrationId, getPrompt('assess','submission'), fetcher);
        if (status === 'unavailable') message.retry({delaySeconds:60}); else message.ack();
      } catch { message.retry({delaySeconds:60}); }
      continue;
    }
    const tutorId=message.body?.tutorTurnId;
    if (tutorId && /^tur_[0-9a-f-]{36}$/.test(tutorId)) {
      if (!db || !apiKey || !tutorPrompt) { message.retry({delaySeconds:60}); continue; }
      try {
        const outcome=await answerTutor(db,env,tutorId,tutorPrompt,undefined,fetcher);
        if (outcome==='ineligible') await db.prepare(`UPDATE tutor_turns SET status='blocked' WHERE id=? AND status='queued'
          AND EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=tutor_turns.lesson_id AND l.completed_at IS NOT NULL)`).bind(tutorId).run();
        if (outcome==='queued' || outcome==='claimed') message.retry({delaySeconds:90}); else message.ack();
      } catch { message.retry({delaySeconds:90}); }
      continue;
    }
    const id = message.body?.jobId;
    if (!db || !id || !/^job_[0-9a-f]{20}$/.test(id) || env.OPENAI_ENABLED !== 'true') {
      message.ack();
      continue;
    }
    const job = await readJob(db, id);
    if (job && holdsListeningLease(job)) {
      console.info(JSON.stringify({component:'openai-queue',jobId:id,event:'listening_authoring_held'}));
      message.ack();
      continue;
    }
    if (job && isLegacyDailyGroup(job) && job.status==='queued') {
      const now = new Date();
      try {
        if (job.expires_at<=now.toISOString() || await splitLegacyDaily(db,env,job,now) !== 'retry') message.ack();
        else message.retry({delaySeconds:60});
      } catch {
        message.retry({delaySeconds:60});
      }
      continue;
    }
    if (!job?.subject_id || !['queued', 'leased'].includes(job.status)) {
      message.ack();
      continue;
    }
    if (job.assignment_protocol===1 && job.dedupe_key?.endsWith(':r1')) {
      const held = await db.prepare(`UPDATE ai_jobs SET status='failed',finished_at=?,updated_at=?,
        error='Yêu cầu thử lại không có xác nhận của chủ sổ.'
        WHERE id=? AND status='queued' AND ${unmarkedGoalTimeoutChildSql('ai_jobs')}`)
        .bind(new Date().toISOString(),new Date().toISOString(),id).run();
      if (held.meta.changes) { message.ack(); continue; }
    }
    const planSubject = job.kind === 'plan' && bucket && apiKey ? await queuePlanSubject(db,job.subject_id) : null;
    if (!(job.kind === 'plan' && bucket && apiKey ? planSubject : await aiSubjectEnabled(db,env,job.subject_id))) {
      message.ack();
      continue;
    }
    if (!apiKey) {
      message.retry({ delaySeconds: 60 });
      continue;
    }
    let ownedLeaseHash: string | null = null;
    let stage = 'lease';
    // Observability only. Never feed these codes into timeout or replacement policy.
    let goalStage = 'unknown';
    let reportGoalFailure: (() => void) | undefined;
    let reportGoalTerminal: ((storedError: string | null, reservations: number | undefined) => void) | undefined;
    let assessDiagnostic: string | null = null;
    try {
      const leaseAt = new Date();
      // An incompatible lease may have outlived the previous build. Release its
      // unspent work for a new snapshot but never recycle a paid attempt.
      const retired=await retireLegacyWeeklyPracticeLease(db,job,client.id,leaseAt);
      if(retired){
        if(retired.status==='queued')message.retry({delaySeconds:30});
        else message.ack();
        continue;
      }
      const goalAssignment = job.assignment_protocol === 1;
      if (goalAssignment) {
        // Listening is optional: a seeding failure leaves the text lesson path intact.
        const seeded = await seedDefaultGoalListening(db, job, env, leaseAt).catch(() => 'failed' as const);
        if (seeded !== 'not_authorized' && seeded !== 'present' && seeded !== 'unsupported')
          console.info(JSON.stringify({ component: 'goal-listen', jobId: id, event: 'default_competency', state: seeded }));
      }
      const goalListenGrant = goalAssignment ? await issueGoalListen(db, job, env) : undefined;
      if (goalListenGrant) await seedFixedGermanListening(db, job, env, goalListenGrant, leaseAt);
      // Preserve the text-only handoff even if a delayed enable precedes delivery.
      const textOnly = isDailyReplacement(job) && job.ref_id?.startsWith(ordinaryReplacementRef) &&
        !!await db.prepare("SELECT 1 FROM ai_jobs WHERE id=? AND json_extract(outcome,'$.textOnly')=1")
          .bind(job.ref_id.slice(ordinaryReplacementRef.length)).first();
      const tts = goalAssignment || textOnly ? null : listeningSpeech({
        languagePlan: job.language_plan === 1,
        goalV1: false,
        ttsEnabled: planSubject?.tts === 1,
        subjectId: job.subject_id,
        realtimeIds: env.OPENAI_REALTIME_TTS_SUBJECT_IDS,
      });
      const pilot = tts === 'pilot';
      const [lease] = await leaseJobs(db, client, {
        kinds: [job.kind], subjectIds: [job.subject_id], jobId: id, max: 1,
        capabilities: ['adaptive-plan', 'local-grading', managedListeningCapability, 'lesson-v3', 'roadmap-v2', notebookIntentCapability, languagePlanCapability, languageScenarioCapability, languageJourneyCapability, goalAssignmentCapability, sourceScopeCapability, 'vision', ...(goalListenGrant ? [goalListenCapability] : []), ...(tts ? ['tts'] : [])],
        ...(tts ? { ttsVoices: pilot ? openAiRealtimeLanguageVoices : job.language_plan === 1 ? openAiLanguageVoices : openAiGermanVoices } : {}),
        runner: { name: 'openai-staging', version: '1', model: 'openai' },
      }, 'staging', leaseAt, env, { goalListenGrant, nativeProfileAuthor: true });
      const leaseReadyAt = Date.now();
      if (!lease) {
        const current = await readJob(db, id);
        if (current?.status === 'queued' || (current?.status === 'leased' && current.lease_client_id === client.id))
          message.retry({ delaySeconds: 60 });
        else message.ack();
        continue;
      }
      const token = lease.leaseToken;
      const active = await leasedJob(db, client, id, token);
      ownedLeaseHash = active.lease_token_sha256;
      const planGuard = job.kind === 'plan' && job.purpose === 'daily' ? dailyContextGuard(active) : null;
      const checkPlan = planGuard ? () => assertDailyContext(db,active) : undefined;
      const openingStillCurrent = isClassifiedOpening(active) || active.assignment_protocol===1 && active.purpose==='initial' ? `
        AND lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
        AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id AND u.status='active'
          WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.status='setup'
            AND CASE WHEN ai_jobs.assignment_protocol=1 THEN s.opening_protocol=1 ELSE s.setup_protocol=2 END
            AND s.revision=json_extract(ai_jobs.context_snapshot,'$.subjects[0].revision'))` : '';
      let speechLimit = false;
      const logAudioFailure = (event: string, details: object) => console.warn(JSON.stringify({
        component: 'openai-queue-tts', jobId: id, leaseCount: active.lease_count, event, ...details,
      }));
      const snapshot = JSON.parse(active.context_snapshot!);
      const goalTimeoutRetry = isGoalTimeoutChild(active);
      const timeoutRetry = isTimeoutReplacement(active) || goalTimeoutRetry;
      const goalRetryAuthorized = () => !goalTimeoutRetry ||
        goalDailyRolloutActive(env,active.learning_day) || goalWriterForBook(env,active.learning_day,active.learner_id,job.subject_id!);
      const ordinaryDaily = active.kind==='plan' && active.purpose==='daily' && active.trigger==='scheduled' &&
        active.adaptive===1 && active.language_plan===0 && active.assignment_protocol===0 &&
        !!active.dedupe_key && !active.dedupe_key.includes(':manual:') && snapshot.subjects?.length===1 && !!snapshot.adaptive &&
        !snapshot.explorations?.length && !!await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=?
          AND ${ordinaryTimeoutBookSql}`).bind(active.subject_id,active.learner_id).first();
      const extendedGoal = goalAssignment && active.kind==='plan' && active.purpose==='daily' && active.trigger==='scheduled' &&
        !!await db.prepare(`SELECT 1 FROM ai_jobs j WHERE j.id=? AND ${goalKnowledgeDailySql('j')}
          AND ((${goalDailyParentKeySql('j')}) OR ?=1)`).bind(id,Number(goalTimeoutRetry)).first();
      if (extendedGoal) reportGoalTerminal = (storedError, reservations) => {
        const terminal = storedError===goalPreSendDiagnostic ? 'verified_pre_send'
          : storedError===goalTimeoutDiagnostic ? 'explicit_timeout'
          : goalStage==='contract_error' || goalStage==='plan_validation_error' || goalStage==='dry_run_422' ? 'validation_rejected'
          : 'unconfirmed';
        console.warn(JSON.stringify({component:'openai-queue',event:'goal_terminal_receipt',jobId:id,
          leaseCount:active.lease_count,stage:goalStage,terminal,
          reservation:reservations===0?'none':reservations===1?'one':'unknown'}));
      };
      if (extendedGoal && !goalTimeoutRetry) {
        goalStage = 'before_send';
        reportGoalFailure = () => console.warn(JSON.stringify({
          component: 'openai-queue', event: 'goal_failure', jobId: id, leaseCount: active.lease_count, stage: goalStage,
        }));
      }
      const goalDeadline = (row: typeof active) =>
        Math.min(invocationDeadline, Date.parse(row.lease_expires_at!), Date.parse(row.expires_at)) - goalPersistenceReserveMs;
      let providerDeadline = goalDeadline(active);
      const remainingMs = (retryable = false) => {
        const remaining = Math.min(goalProviderMaxMs, providerDeadline - Date.now());
        if (!(remaining >= goalProviderMinMs)) throw Object.assign(new Error(goalWindowError), { retryable });
        return remaining;
      };
      const timing = (stage: string, ms: number) => {
        if (stage === 'headers') goalStage = 'request';
        if (stage === 'body') goalStage = 'response';
        console.info(JSON.stringify({
          component: 'openai-goal-timing', stage, ms: Math.max(0, ms),
        }));
      };
      if (extendedGoal) timing('lease', leaseReadyAt - leaseAt.getTime());
      const measureGoal = async <T>(stage: string, work: () => Promise<T>) => {
        if (!extendedGoal) return work();
        const started = Date.now();
        try { return await work(); }
        finally { timing(stage, Date.now() - started); }
      };
      const traceFetch: typeof fetch = extendedGoal ? (input, init) => {
        goalStage='request';
        return fetcher(input,init);
      } : fetcher;
      const engine = openAiEngine({ apiKey, kind: job.kind, purpose: job.purpose, fetcher:traceFetch, allowVision: true, priceTable: env.AI_PRICE_TABLE,
        ...(extendedGoal ? { requestWindow: { remainingMs, timing } } : {}), beforeFetch: async lane => {
          goalStage = 'reservation';
        if (!goalRetryAuthorized()) throw new DailyContextChanged();
        const profileGuard = learnProfileAuthorGuard(active, env);
        const transfer = await assertTransferRevisitCurrent(db,active,env,snapshot.errorRevisitTarget);
        const extraGuard = job.kind === 'plan' ? managedExtraGuard(active,snapshot,env.LEARN_ENGINE_REV2_EXTRA_ENABLED) : null;
        const written = managedWrittenGuard(active,snapshot,env.LEARN_ENGINE_REV2_ENABLED);
        const listeningGuard = job.kind === 'plan' ? managedListeningGuard(active,snapshot,env.LEARN_ENGINE_REV2_LISTEN_ENABLED)
          : managedListeningAssessmentGuard(active,snapshot);
        // Keep D1's expression depth bounded while checking the same row and
        // context in the statement that reserves the call.
        const recoveryContext = goalTimeoutRetry && planGuard
          ? `WITH recovery_context AS MATERIALIZED (SELECT id FROM ai_jobs WHERE id=? AND (${planGuard.sql})),
            recovery_sources AS MATERIALIZED (SELECT id FROM ai_jobs WHERE id=? AND (${planSourcesAllowedSql})) ` : '';
        const reservation = db.prepare(`${recoveryContext}UPDATE ai_jobs SET openai_calls=openai_calls+1
          ${active.assignment_protocol===1 ? ',assignment_call_serial=openai_calls+1' : ''}
          WHERE id=? AND openai_calls<${lane === 'assess' || goalTimeoutRetry || extendedGoal ? '1' : openAiCallLimitSql('ai_jobs')}
          AND status='leased' AND lease_token_sha256=? AND ?=1
          ${extendedGoal ? `AND ${goalKnowledgeDailySql('ai_jobs')}
            AND (${goalTimeoutRetry ? '1' : goalDailyParentKeySql('ai_jobs')})
            AND min(lease_expires_at,expires_at,?)>=
              strftime('%Y-%m-%dT%H:%M:%fZ','now','+${(goalPersistenceReserveMs + goalProviderMinMs) / 1000} seconds')` : ''}
          AND ${recoveryContext ? 'id IN (SELECT id FROM recovery_sources)' : job.kind==='plan' ? planSourcesAllowedSql : jobKnowledgeAllowedSql}
          ${openingStillCurrent} AND ${profileGuard.sql}
          ${recoveryContext ? 'AND id IN (SELECT id FROM recovery_context)' : planGuard ? 'AND ' + planGuard.sql : ''}
          ${extraGuard ? 'AND (' + extraGuard.sql + ')' : ''}
          AND (${written.sql}) AND (${listeningGuard.sql})
          ${transfer ? 'AND EXISTS(' + liveTransferConsentSql + ')' : ''}`)
          .bind(...(recoveryContext ? [id,...planGuard!.bindings,id] : []),
            id, active.lease_token_sha256, Number(env.OPENAI_ENABLED === 'true' && goalRetryAuthorized()),
            ...(extendedGoal ? [new Date(invocationDeadline).toISOString()] : []), ...profileGuard.bindings,
            ...(recoveryContext ? [] : planGuard?.bindings ?? []), ...(extraGuard?.bindings ?? []),
            ...written.bindings, ...listeningGuard.bindings, ...(transfer ? consentParams(transfer) : []));
        const week=weeklyPracticeStatement(db,active,crypto.randomUUID(),new Date());
        let counted;
        try {
          if (extendedGoal) remainingMs(true);
          counted=week ? (await db.batch([week.guard,reservation,week.cleanup]))[1] : await reservation.run();
        } catch(error) {
          if(week&&String(error).includes('CHECK'))await assertWeeklyPracticeCurrent(db,active,new Date());
          throw error;
        }
        if (!counted.meta.changes) {
          await assertJobKnowledgeScope(db,active);
          await assertManagedWrittenCurrent(db,active,snapshot,env.LEARN_ENGINE_REV2_ENABLED);
          await assertManagedListeningCurrent(db,active,snapshot,env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
          await assertManagedExtraCurrent(db,active,snapshot,env.LEARN_ENGINE_REV2_EXTRA_ENABLED);
          await checkPlan?.();
          const error = new Error('Sổ hoặc quyền chạy vừa thay đổi, hay đã hết số lượt gọi.');
          // No reservation was recorded by this attempt. The fail handler retries
          // only a job whose counters still confirm that no model call was made.
          throw openingStillCurrent ? Object.assign(error, { retryable: true }) : error;
        }
        if (extendedGoal) {
          const currentLease = await leasedJob(db,client,id,token);
          providerDeadline = Math.min(providerDeadline, goalDeadline(currentLease));
          if (env.OPENAI_ENABLED !== 'true' || !goalRetryAuthorized()) throw new DailyContextChanged();
        }
      } });
      const guidedProfile = typeof (snapshot as GuidedPlanSnapshot).learnProfileReceipt === 'string';
      delete snapshot.learnProfileReceipt;
      delete snapshot.weeklyPracticeProof;
      const ttsSubjectIds = !goalAssignment && job.kind === 'plan' && bucket
        ? snapshot.subjects?.length === 1 && snapshot.subjects[0].subjectId === job.subject_id
          ? tts ? [job.subject_id] : []
          : await aiSubjects(db,env,true)
        : [];
      const identity = await db.prepare('SELECT name FROM user WHERE id=?').bind(job.learner_id).first<{name:string}>();
      engine.privateNames = [job.learner_id, identity?.name].filter((name): name is string => !!name);
      const photos = (snapshot.attempts ?? []).flatMap((a: {attachments: {attachmentId: string; expired: boolean}[]}) => a.attachments);
      const attachmentCount = job.kind === 'assess' ? await db.prepare("SELECT coalesce(sum(json_array_length(attachment_ids)),0) AS n FROM attempts WHERE learner_id=? AND id IN (SELECT value FROM json_each(?))").bind(job.learner_id, JSON.stringify((snapshot.attempts ?? []).map((a: {attemptId:string}) => a.attemptId))).first<{n:number}>() : null;
      let photoError: string | null = attachmentCount && attachmentCount.n !== photos.length ? 'Có quá nhiều ảnh hoặc ảnh không còn; không thể chấm bài.' : null;
      const { results: availablePhotos = [] } = photos.length && !photoError
        ? await db.prepare('SELECT id,r2_key,mime,bytes FROM attachments WHERE learner_id=? AND deleted_at IS NULL AND expires_at>? AND id IN (SELECT value FROM json_each(?))')
          .bind(job.learner_id, new Date().toISOString(), JSON.stringify(photos.map((photo: { attachmentId: string }) => photo.attachmentId)))
          .all<{ id: string; r2_key: string; mime: string; bytes: number }>()
        : {};
      const photosById = new Map(availablePhotos.map(photo => [photo.id, photo]));
      const photoData = new Map<string, {mime: string; base64: string}>();
      let totalBytes = 0;
      for (const photo of photos) {
        if (photoError) break;
        const row = photosById.get(photo.attachmentId);
        if (photo.expired || !row || !bucket) { photoError = 'Ảnh đã bị xoá hoặc hết hạn; không thể chấm bài.'; break; }
        if (row.bytes > 3000000 || !['image/jpeg','image/png','image/webp'].includes(row.mime)) { photoError = 'Ảnh quá lớn hoặc định dạng không được hỗ trợ; không thể chấm bài.'; break; }
        const object = await bucket.get(row.r2_key);
        if (!object) { photoError = 'Ảnh đã bị xoá hoặc không còn trong kho; không thể chấm bài.'; break; }
        if (object.size > 3000000) { photoError = 'Ảnh quá lớn; không thể chấm bài.'; break; }
        const bytes = new Uint8Array(await object.arrayBuffer());
        if (!bytes.length || bytes.length > 3000000) { photoError = 'Ảnh rỗng hoặc quá lớn; không thể chấm bài.'; break; }
        totalBytes += bytes.length;
        if (totalBytes > 8000000) { photoError = 'Tổng kích thước ảnh vượt 8 MB; không thể chấm bài.'; break; }
        photoData.set(photo.attachmentId, {mime: row.mime, base64: Buffer.from(bytes).toString('base64')});
      }
      if (photoError) {
        await failLeasedJob(db, active, false);
        await db.prepare("UPDATE ai_jobs SET error=? WHERE id=? AND status='failed'").bind(photoError, id).run();
        message.ack(); continue;
      }
      const processed = await processJob({
        attachment: async (_lease: unknown, attachmentId: string) => { const image = photoData.get(attachmentId); if (!image) throw new Error('Ảnh đã hết hạn.'); return image; },
        context: () => measureGoal('context', async () => {
          await assertJobKnowledgeScope(db,active);
          await assertManagedListeningCurrent(db,active,snapshot,env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
          await assertManagedExtraCurrent(db,active,snapshot,env.LEARN_ENGINE_REV2_EXTRA_ENABLED);
          await assertTransferRevisitCurrent(db,active,env,snapshot.errorRevisitTarget);
          return snapshot;
        }),
        checkPlan,
        heartbeat: async () => heartbeat(db, client, id, token),
        result: async (_lease: unknown, body: unknown, dry: boolean) => {
          stage = dry ? 'validate_result' : 'save_result';
          goalStage = stage;
          if (!goalRetryAuthorized() || (goalTimeoutRetry || isMarkedDailyReplacement(active) || ordinaryDaily && isDailyReplacement(active)) &&
              env.OPENAI_ENABLED !== 'true') throw new DailyContextChanged();
          const response = await measureGoal(stage, () => applyResult(db, client, id, token, body, dry, new Date(), env.AI_PRICE_TABLE, bucket, ttsSubjectIds, {
            checkDailyContext: true, speaking: env, goalListen: env, profileAuthor: env,
            managedEngineIssuance: env.LEARN_ENGINE_REV2_ENABLED, managedListeningIssuance: env.LEARN_ENGINE_REV2_LISTEN_ENABLED,
            managedExtraIssuance: env.LEARN_ENGINE_REV2_EXTRA_ENABLED,
            goalTimeoutAuthorized: () => env.OPENAI_ENABLED==='true' && goalRetryAuthorized(),
          }));
          return { status: response.status, body: response };
        },
        state: async () => {
          const current = await measureGoal('readback', () => readJob(db, id));
          return { status: current?.status, outcome: current?.outcome ? JSON.parse(current.outcome) : null, resultHash:current?.prepared_result_hash ?? current?.result_hash };
        },
        fail: async (_lease: unknown, reason: string, retryable: boolean) => {
          if (checkPlan && reason === dailyContextChangedMessage) return finishStaleDailyLease(db, active);
          const count = await db.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').bind(id).first<{openai_calls:number}>();
          const result = await failLeasedJob(db, await leasedJob(db, client, id, token), retryable && (count?.openai_calls ?? 0) === 0,
            new Date(), reason === 'openai: ' + openAiPlanTimeout + '.' && (ordinaryDaily || extendedGoal)
              ? extendedGoal ? goalTimeoutDiagnostic : openAiPlanTimeout
              : isFixedGoalListenError(reason) ? reason : undefined, extendedGoal && !goalTimeoutRetry);
          if (result.status === 'failed') reportGoalFailure?.();
          return result;
        },
      }, lease, engine, {
        getPrompt, guidedProfile, ordinaryDaily, ...(timeoutRetry || extendedGoal ? {maxRounds:1} : {}),
        ...(goalTimeoutRetry || extendedGoal ? {retryUncertainResult:false} : {}),
        ...(snapshot.goalFreshAudio===1&&bucket&&!guidedProfile ? {
          prepareAudio:async (_ctx:unknown,result:unknown)=>{
            const verify=async ()=>{
              const current=await leasedJob(db,client,id,token);
              await assertJobKnowledgeScope(db,current);
              await assertManagedListeningCurrent(db,current,snapshot,env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
              await checkPlan?.();
              return current;
            };
            const current=await verify();
            const deadline=Math.min(invocationDeadline,Date.parse(current.expires_at),Date.parse(current.lease_expires_at!))-audioPersistenceReserveMs;
            return prepareFreshGoalAudio(db,bucket,current,result,env,deadline,verify,fetcher);
          },
        } : tts && bucket && !guidedProfile ? { prepareAudio: async (context: Parameters<typeof uploadOpenAiPlanAudio>[0],
          result: Parameters<typeof uploadOpenAiPlanAudio>[1], uploaded: Set<string>) => {
          try {
            const verify = async () => {
              const current = await leasedJob(db,client,id,token);
              await assertManagedListeningCurrent(db,current,snapshot,env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
              if (isMeasuredListeningLease(current) &&
                  (env.OPENAI_ENABLED !== 'true' || (await queuePlanSubject(db,job.subject_id!))?.tts !== 1))
                throw new DailyContextChanged();
              return current;
            };
            const currentLease = await verify();
            // Share the invocation budget across variants, repairs and all deliveries in this batch.
            const synthesisDeadline = Math.min(invocationDeadline, Date.parse(currentLease.expires_at),
              Date.parse(currentLease.lease_expires_at!)) - audioPersistenceReserveMs;
            return await uploadOpenAiPlanAudio(context, result, apiKey, synthesisDeadline, async (request, hash) => {
              return uploadAudio(db, bucket, request, await verify(), hash, verify,new Date(),true);
            }, uploaded, entry => console.info(JSON.stringify({ component: 'openai-queue-tts', jobId: id, ...entry })),
            fetcher, db, id, speechJobLimit(env.OPENAI_SPEECH_MAX_PER_JOB), async () => {
              if (env.OPENAI_ENABLED !== 'true') throw new Error('OpenAI hiện đã tắt.');
              await verify();
              await checkPlan?.();
            }, bucket,active.lease_token_sha256!, async () => {
              if (!bucket.get || env.OPENAI_ENABLED !== 'true') throw new DailyContextChanged();
              await checkPlan?.();
              await markExtendedListeningLease(db,await verify());
            });
          } catch (error) {
            if (error instanceof DailyContextChanged) throw error;
            if (error instanceof QueueAudioError && ['speech_call_limit', 'speech_job_limit'].includes(error.diagnostic.code)) speechLimit = true;
            logAudioFailure('audio_error', error instanceof QueueAudioError ? error.diagnostic : {
              stage: 'unexpected', code: 'audio_unexpected',
            });
            throw error;
          }
        } } : {}),
        log: (entry?: { event: string; errors?: unknown[]; passed?: boolean; code?: string }) => {
          if (job.kind === 'assess' && entry?.event === 'assess_cleanup' && ['auto_diagnosis','rubric_max','check_item','mastery_proposal','evidence_trim'].includes(entry.code ?? ''))
            console.info(JSON.stringify({component:'openai-queue',jobId:id,event:'assess_cleanup',code:entry.code}));
          if (job.kind === 'assess' && entry?.event === 'assess_first_validation' && typeof entry.passed === 'boolean')
            console.info(JSON.stringify({component:'openai-queue',jobId:id,event:'assess_first_validation',passed:entry.passed}));
          if (job.kind === 'assess' && entry) assessDiagnostic = assessIssue(entry) ?? assessDiagnostic;
          if (job.kind === 'plan' && entry && contentEvents.has(entry.event)) {
            goalStage = entry.event;
            const details = { stage: 'lesson_validation', issues: contentIssues(entry.errors) };
            if (tts) logAudioFailure(entry.event, details);
            else console.warn(JSON.stringify({ component: 'openai-queue', jobId: id, event: entry.event, ...details }));
          }
          if (job.purpose === 'recheck' && entry && ['engine_error', 'contract_error', 'dry_run_422'].includes(entry.event)) {
            console.warn(JSON.stringify({ component: 'openai-queue', jobId: id, purpose: job.purpose, event: entry.event }));
          }
        },
      });
      const current = await readJob(db, id);
      if (current?.status === 'failed' && !(current.result_hash && current.outcome)) {
        const counter = await db.prepare('SELECT openai_calls,error FROM ai_jobs WHERE id=?').bind(id).first<{openai_calls:number;error:string|null}>();
        reportGoalTerminal?.(counter?.error ?? null,counter?.openai_calls);
        if (speechLimit) await db.prepare("UPDATE ai_jobs SET error='Chưa tạo được âm thanh: đã hết giới hạn lượt gọi hoặc quyền sử dụng đã thay đổi.' WHERE id=? AND status='failed'").bind(id).run();
        else if (job.kind === 'assess' && assessDiagnostic) await db.prepare("UPDATE ai_jobs SET error=? WHERE id=? AND status='failed'").bind(assessDiagnostic, id).run();
        const detail = 'error' in processed && typeof processed.error === 'string'
          ? openAiFailureDetail(processed.error) : undefined;
        if (!speechLimit && !assessDiagnostic && counter?.openai_calls===2 &&
            !(extendedGoal && detail===openAiPlanTimeout) && processed.error!==dailyContextChangedMessage)
          await db.prepare("UPDATE ai_jobs SET error='Đã dùng hết 2 lần gọi OpenAI; lượt xử lý không hoàn thành.' WHERE id=? AND status='failed'").bind(id).run();
        if (detail && !(extendedGoal && detail===openAiPlanTimeout) && counter?.error!==goalPreSendDiagnostic && !speechLimit && !assessDiagnostic && counter?.openai_calls !== 2)
          await db.prepare("UPDATE ai_jobs SET error=? WHERE id=? AND status='failed' AND lease_client_id=? AND error IS NOT ?")
          .bind(detail, id, client.id, goalPreSendDiagnostic).run();
        console.warn(JSON.stringify({ component: 'openai-queue', jobId: id, leaseCount: active.lease_count, kind: job.kind,
          event: 'queue_failed', status: current.status, ...(detail ? { detail } : {}) }));
      }
      if (current?.status === 'queued') message.retry({ delaySeconds: 30 });
      else if (current?.status === 'leased') throw new Error('Job remained leased after processing.');
      else message.ack();
    } catch (error) {
      console.warn(JSON.stringify({ component: 'openai-queue', jobId: id, event: 'queue_exception', stage,
        ...(error instanceof ApiError ? { httpStatus: error.status }
          : { errorName: error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : 'Error' }) }));
      // A result write can have committed despite a lost response. Read it first;
      // only fail our own still-active, unclaimed lease, never a saved result.
      try {
        const current = await readJob(db, id);
        if (current?.status === 'prepared' || current?.status === 'succeeded' || current?.status === 'failed' || current?.status === 'expired' || current?.status === 'cancelled') {
          message.ack();
        } else if (current?.status === 'leased' && ownedLeaseHash && current.lease_token_sha256 === ownedLeaseHash) {
          const count = await db.prepare('SELECT openai_calls FROM ai_jobs WHERE id=?').bind(id).first<{openai_calls:number}>();
          if(error instanceof WeeklyPracticeChanged){
            const after=await failLeasedJob(db,current,(count?.openai_calls??0)===0,new Date(),error.message);
            if(after.status==='queued')message.retry({delaySeconds:30});
            else message.ack();
          } else if ((count?.openai_calls ?? 0) > 0) {
            await failLeasedJob(db, current, false);
            reportGoalFailure?.();
            reportGoalTerminal?.(null,count?.openai_calls);
            await db.prepare("UPDATE ai_jobs SET error=? WHERE id=? AND status='failed'").bind(assessDiagnostic ?? 'Không hoàn tất được công việc sau khi gọi AI.', id).run();
            message.ack();
          } else message.retry({ delaySeconds: 60 });
        } else message.retry({ delaySeconds: 60 });
      } catch {
        // A transient D1 failure leaves the delivery retryable; never guess the result.
        message.retry({ delaySeconds: 60 });
      }
    }
  }
}

export async function redispatchOpenAi(env: Cloudflare.Env, now: Date) {
  if (!env.DB) return;
  const assessment = runAssessmentHandoffTick(env.DB, env);
  try {
    await failExpiredOpenAiJobs(env.DB, now);
    await recoverCalibrationJobs(env.DB, env, now);
    if (!env.AI_QUEUE || !env.OPENAI_API_KEY || env.OPENAI_ENABLED !== 'true') return;
    const { results } = await env.DB.prepare(
      `SELECT id FROM ai_jobs
        WHERE (EXISTS(SELECT 1 FROM subjects WHERE id=ai_jobs.subject_id)
          OR (subject_id IS NULL AND kind='plan' AND purpose='daily' AND trigger='scheduled' AND status='queued'))
        AND ${groupedCapacityAvailableSql('?')}
        AND NOT EXISTS(SELECT 1 FROM assessment_work w WHERE w.job_id=ai_jobs.id AND w.phase='linked')
        AND expires_at>? AND updated_at<=?
        ${measuredListeningAuthoring ? '' : `AND NOT (${heldListeningAuthoringSql})`}
        AND (status='queued' OR (status='leased' AND lease_client_id=? AND lease_expires_at<=? AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)))
        AND (trigger<>'deferred' OR purpose IN ('initial','submission','recheck'))
        ORDER BY priority DESC, created_at, id LIMIT 10`,
    ).bind(dailyJobCap(env), now.toISOString(), new Date(now.getTime() - 120000).toISOString(),
      client.id, now.toISOString()).all<{ id: string }>();
    for (const job of results) await env.AI_QUEUE.send({ jobId: job.id });
    const {results:turns}=await env.DB.prepare(`SELECT t.id FROM tutor_turns t JOIN learning_lessons l ON l.id=t.lesson_id
      JOIN learner_settings s ON s.user_id=t.learner_id JOIN lesson_items i ON i.lesson_id=t.lesson_id AND i.item_id=t.item_id
      WHERE EXISTS(SELECT 1 FROM subjects WHERE id=l.subject_id) AND s.tutor_enabled=1 AND l.completed_at IS NULL
      AND i.flag IS NOT 'item_void' AND ((t.status='queued' AND t.created_at<=?) OR (t.status='streaming' AND t.lease_expires_at<=?))
      ORDER BY t.created_at LIMIT 10`).bind(new Date(now.getTime()-120000).toISOString(),now.toISOString()).all<{id:string}>();
    for (const turn of turns) await env.AI_QUEUE.send({tutorTurnId:turn.id});
  } finally {
    await assessment;
  }
}
