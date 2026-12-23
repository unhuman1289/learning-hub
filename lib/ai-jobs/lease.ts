import { assertListeningLeaseAvailable, heldListeningAuthoringSql, listeningAuthoringRevision, measuredListeningAuthoring } from '../audio/listening-authoring.ts';
import { managedListeningCapability, managedListeningGuard } from './managed-listening.ts';
import { adaptFromWeeklyPractice } from './weekly-profile.ts';
import { guidedPlanSnapshot } from './learn-profile-author.ts';
import type { BriefBindings } from '../subjects/learn-profile-scope.ts';
import { fixedGoalListenFocuses } from './fixed-goal-listen.ts';
import { ordinaryReplacementSql, timeoutReplacementSql } from './daily-timeout.ts';
import { goalTimeoutChildSql, unmarkedGoalTimeoutChildSql, goalKnowledgeDailySql, goalDailyParentKeySql, goalPreSendDiagnostic } from './goal-timeout.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';
import { LegacyDailySourceSplit, groupedCapacityAvailableSql, splitLegacyDaily } from './legacy-daily-sources.ts';
import { dailyJobCap, type QueueBindings } from './queue.ts';
import { notebookSourceJobSql, NotebookSourceHold } from './source-authority.ts';
import { holdNotebookPlan } from './source-hold.ts';
import { sourceScopeCapability } from '../subjects/source-scope.ts';
import type { TtsVoices } from '../contracts/lesson-package-v3.ts';
import { goalAssignmentCapability, type VerifiedGoalListenGrant } from '../contracts/goal-assignment.ts';
import { languageJourneyCapability, languageScenarioCapability, languagePlanCapability } from '../contracts/language-plan.ts';
import type { PlanContext } from '../contracts/ai-common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { berlinDay } from '../daily-policy.ts';
import { ApiError } from '../api-error.ts';
import { sha256Hex, type AutomationClient } from '../auth/automation.ts';
import { buildPlanContext, type GoalListenBindings } from './context/plan.ts';
import { AssessmentContextTooLarge, buildAssessContext } from './context/assess.ts';
import { managedWrittenGuard } from './managed-engine.ts';
import type { Job } from './context/common.ts';
import { classifiedOpeningSql, isClassifiedOpening, notebookIntentCapability, openAiCallLimitSql } from '../subjects/intent.ts';
import { pendingPrimaryAssessmentSql } from './daily-context.ts';
import { AmbiguousRubricError } from './apply/rubric.ts';
export async function readJob(db: EvidenceDb, id: string) {
  return db.prepare("SELECT j.*, CASE WHEN EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=j.id) THEN 'prepared' ELSE j.status END AS status, (SELECT p.result_hash FROM prepared_daily_plans p WHERE p.job_id=j.id) AS prepared_result_hash FROM ai_jobs j WHERE id=?").bind(id).first<Job>();
}
export function permits(client: AutomationClient, job: Pick<Job, 'kind' | 'purpose' | 'trigger' | 'learner_id'>) {
  return (
    client.scopes.includes(job.kind === 'plan' ? 'jobs:plan' : 'jobs:assess') &&
    !!client.purposes?.includes(job.purpose) &&
    !!client.triggers?.includes(job.trigger) &&
    (!client.learnerIds || client.learnerIds.includes(job.learner_id))
  );
}
export async function maintainJobs(db: EvidenceDb, now = new Date()) {
  const stamp = now.toISOString();
  const available = measuredListeningAuthoring ? '1' : `NOT (${heldListeningAuthoringSql})`;
  await db.batch([
    db.prepare(`UPDATE ai_jobs SET status='cancelled',error='Sổ hoặc hồ sơ đã được lưu trữ.',finished_at=?,updated_at=?
      WHERE status='queued' AND (${classifiedOpeningSql('ai_jobs', "s.status='archived' OR NOT EXISTS(SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active')")})`).bind(stamp, stamp),
    db.prepare(`UPDATE disputes SET status='needs_human' WHERE status='rechecking' AND EXISTS (
      SELECT 1 FROM ai_jobs j WHERE j.ref_id=disputes.id AND j.learner_id=disputes.learner_id
      AND j.purpose='recheck' AND j.status='leased' AND j.lease_client_id='openai-staging'
      AND j.lease_expires_at<=? AND j.openai_calls>=2 AND j.apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=j.id))`).bind(stamp),
    db.prepare(`UPDATE ai_jobs SET status='failed',error='Không hoàn tất được công việc sau khi gọi AI.',
      finished_at=?,updated_at=?,lease_token_sha256=NULL,lease_expires_at=NULL
      WHERE status='leased' AND lease_client_id='openai-staging' AND lease_expires_at<=?
      AND ${available} AND openai_calls>=${openAiCallLimitSql('ai_jobs')} AND apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)`).bind(stamp, stamp, stamp),
    db
      .prepare(`UPDATE ai_jobs SET status='expired',finished_at=?,updated_at=? WHERE status IN ('queued','leased') AND expires_at<=? AND ${available} AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)`)
      .bind(stamp, stamp, stamp),
    db
      .prepare(
        `UPDATE ai_jobs SET status=CASE WHEN lease_count>=3 THEN 'failed' ELSE 'queued' END,error='Lease hết hạn',finished_at=CASE WHEN lease_count>=3 THEN ? ELSE NULL END,lease_token_sha256=NULL,lease_expires_at=NULL,apply_token=NULL,updated_at=? WHERE status='leased' AND lease_expires_at<=? AND ${available} AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)`,
      )
      .bind(stamp, stamp, stamp),
    db
      .prepare("UPDATE ai_jobs SET trigger='deferred',priority=20,updated_at=? WHERE status='queued' AND trigger='on_demand' AND created_at<?")
      .bind(stamp, new Date(now.getTime() - 15 * 60000).toISOString()),
  ]);
}
type LeaseReceipt = {
  jobId: string; adaptive?: boolean; kind: Job['kind']; purpose: string; trigger: string;
  leaseToken: string; leaseExpiresAt: string | null; contextUrl: string;
};

export async function leaseJobs(
  db: EvidenceDb,
  client: AutomationClient,
  input: { kinds: string[]; subjectIds?: string[]; excludeSubjectIds?: string[]; jobId?: string; textOnly?: boolean; purposes?: string[]; triggers?: string[]; max: number; runner: { name: string; version: string; model: string }; capabilities?: string[]; ttsVoices?: TtsVoices },
  environment: string,
  now = new Date(),
  bindings: GoalListenBindings & QueueBindings & BriefBindings & { LANGUAGE_RECALL_PAUSED?: string; LH_AUDIO_LESSON_KEYS?:string } = {},
  internal: { goalListenGrant?: VerifiedGoalListenGrant; retrySourceHold?: boolean; nativeProfileAuthor?: boolean } = {},
): Promise<LeaseReceipt[]> {
  if(input.subjectIds && !input.subjectIds.length) return [];
  await maintainJobs(db, now);
  const kinds = input.kinds.filter((k) => client.scopes.includes(k === 'plan' ? 'jobs:plan' : 'jobs:assess'));
  const purposes = (client.purposes ?? []).filter((x) => !input.purposes || input.purposes.includes(x));
  const triggers = (client.triggers ?? []).filter((x) => !input.triggers || input.triggers.includes(x));
  if (!kinds.length || !purposes.length || !triggers.length) throw new ApiError(403, 'Client không được lease loại công việc này.');
  const languages = Object.keys(input.ttsVoices ?? {}) as NonNullable<PlanContext['tts']>['languages'];
  const scopedAudio = bindings.LH_AUDIO_LESSON_KEYS==='1';
  const authorizedScopedAudio = client.id===openAiLeaseClientId || input.capabilities?.includes('lesson-audio-key-v1');
  const tts = (!scopedAudio || authorizedScopedAudio) && input.capabilities?.includes('tts') && input.ttsVoices && languages.length
    ? { languages, voices: input.ttsVoices } : undefined;
  const roadmapV2 = input.capabilities?.includes('roadmap-v2') ?? false;
  const supportsNotebookIntent = roadmapV2 && input.capabilities?.includes(notebookIntentCapability);
  const supportsGoalAssignment = roadmapV2 && (input.capabilities?.includes(goalAssignmentCapability) ?? false);
  const supportsLanguagePlan = input.capabilities?.includes(languagePlanCapability) ?? false;
  const supportsLanguageJourney = input.capabilities?.includes(languageJourneyCapability) ?? false;
  const supportsLanguageScenario = input.capabilities?.includes(languageScenarioCapability) ?? false;
  const supportsSourceScope = input.capabilities?.includes(sourceScopeCapability) ?? false;
  const vision = input.capabilities?.includes('vision') && client.scopes.includes('attachments:read') ? 1 : 0;
  const packageFilter = input.capabilities?.includes('lesson-v3') ? '' : `
    AND kind<>'plan'
    AND (kind<>'assess' OR NOT EXISTS(
      SELECT 1 FROM learning_lessons l WHERE l.user_id=ai_jobs.learner_id AND l.package_version='3' AND l.id=CASE ai_jobs.purpose
        WHEN 'submission' THEN (SELECT s.lesson_id FROM submissions s WHERE s.id=ai_jobs.ref_id AND s.learner_id=ai_jobs.learner_id)
        WHEN 'recheck' THEN (SELECT a.lesson_id FROM disputes d JOIN attempts a ON a.id=d.attempt_id WHERE d.id=ai_jobs.ref_id AND a.learner_id=ai_jobs.learner_id)
      END
    ))`;
  const listeningGraderFilter = input.capabilities?.includes(managedListeningCapability) ? '' : `AND NOT (
    kind='assess' AND purpose='submission' AND EXISTS(SELECT 1 FROM submissions sub
      JOIN learning_lessons l ON l.id=sub.lesson_id AND l.user_id=sub.learner_id
      WHERE sub.id=ai_jobs.ref_id AND sub.learner_id=ai_jobs.learner_id
        AND json_extract(l.payload,'$.listeningRevision')=1))`;
  // A fixed-bank request needs the built-in queue's trusted audio grant; do not
  // lease it to other authors, even those advertising ordinary Goal capability.
  const fixedListenFilter = client.id === openAiLeaseClientId && !input.textOnly ? '' : `AND NOT (
    kind='plan' AND purpose='request' AND EXISTS(SELECT 1 FROM learner_requests r WHERE r.id=ai_jobs.ref_id
      AND r.learner_id=ai_jobs.learner_id AND json_extract(r.metadata,'$.focus') IN (${fixedGoalListenFocuses.map(focus => "'"+focus+"'").join(',')})))`;
  // During native-off operation, keep generic nightly replacements on the existing runner.
  // An explicit native timeout receipt always belongs to the OpenAI consumer.
  const runnerReplacementFilter = bindings.OPENAI_ENABLED === 'true' ? ordinaryReplacementSql : timeoutReplacementSql;
  const timeoutFilter = client.id === openAiLeaseClientId ? '' : `AND NOT ${runnerReplacementFilter('ai_jobs')}`;
  const goalTimeoutFilter = client.id === openAiLeaseClientId && internal.nativeProfileAuthor ? '' :
    `AND NOT ${goalTimeoutChildSql('ai_jobs')}`;
  const jobs = [];
  const placeholders = (x: unknown[]) => x.map(() => '?').join(',');
  for (let n = 0; n < input.max; n++) {
    const token = crypto.randomUUID() + crypto.randomUUID(),
      hash = await sha256Hex(token),
      stamp = now.toISOString();
    const job = await db
      .prepare(
        `UPDATE ai_jobs SET status='leased',learning_day=CASE WHEN kind='plan' AND purpose<>'daily' THEN ? ELSE learning_day END,lease_client_id=?,lease_token_sha256=?,lease_expires_at=strftime('%Y-%m-%dT%H:%M:%fZ',?,CASE WHEN kind='plan' THEN '+60 minutes' ELSE '+10 minutes' END),lease_count=lease_count+1,context_snapshot=NULL,context_hash=NULL,
          runner=json_patch(CASE WHEN assignment_protocol=1 THEN json_set(?,'$.goalAssignmentProtocol',1)
            WHEN ${classifiedOpeningSql('ai_jobs')} THEN json_set(?,'$.notebookIntentProtocol',2)
            WHEN language_plan=1 THEN json_patch(json_set(?,'$.languagePlanProtocol',1),
              CASE WHEN journey_version=1 THEN json_object('languageJourneyProtocol',1) ELSE '{}' END) ELSE ? END, CASE WHEN ?=1 AND (${heldListeningAuthoringSql})
              THEN json_object('listeningAuthoringRevision',${listeningAuthoringRevision}) ELSE '{}' END),updated_at=? WHERE id=(SELECT id FROM ai_jobs WHERE status='queued' AND kind IN (${placeholders(kinds)}) AND purpose IN (${placeholders(purposes)}) AND trigger IN (${placeholders(triggers)}) AND expires_at>? AND needs_vision<=? AND (adaptive=0 OR (kind='plan' AND ?=1) OR (kind='assess' AND purpose='submission' AND ?=1) OR (kind='assess' AND purpose='recheck' AND ?=1)) AND NOT (purpose='request' AND trigger='deferred' AND learning_day>=? AND created_at=updated_at AND EXISTS (SELECT 1 FROM learner_requests r WHERE r.id=ai_jobs.ref_id AND r.kind='extra_practice')) ${client.learnerIds ? 'AND learner_id IN (SELECT value FROM json_each(?))' : ''} ${input.subjectIds ? 'AND subject_id IN (' + placeholders(input.subjectIds) + ')' : ''} ${input.textOnly ? `AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.learner_id=ai_jobs.learner_id AND a.attachment_ids<>'[]' AND (a.submission_id=ai_jobs.ref_id OR a.id=(SELECT attempt_id FROM disputes WHERE id=ai_jobs.ref_id AND learner_id=ai_jobs.learner_id)))` : ''} ${input.jobId ? 'AND id=?' : ''} ${input.excludeSubjectIds?.length ? 'AND (subject_id IS NULL OR subject_id NOT IN (SELECT value FROM json_each(?)))' : ''} ${packageFilter}
          ${kinds.includes('plan') ? 'AND '+groupedCapacityAvailableSql('?') : ''}
          ${supportsSourceScope || !kinds.includes('plan') ? '' : `AND NOT ${notebookSourceJobSql('ai_jobs')}`}
          ${fixedListenFilter} ${listeningGraderFilter} ${timeoutFilter} ${goalTimeoutFilter}
          ${kinds.includes('plan') ? 'AND NOT '+unmarkedGoalTimeoutChildSql('ai_jobs') : ''}
          ${measuredListeningAuthoring ? '' : `AND NOT (${heldListeningAuthoringSql})`}
          AND (language_plan=0 OR ?=1) AND (journey_version=0 OR ?=1)
          AND (assignment_protocol=0 OR (?=1 AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
            WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND u.status='active'
            AND CASE WHEN ai_jobs.purpose='initial' THEN s.status='setup' AND s.opening_protocol=1 ELSE s.status='active' END)))
          AND NOT (${classifiedOpeningSql('ai_jobs', "?=0 OR s.status<>'setup' OR NOT EXISTS(SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active')")})
          AND NOT (language_plan=0 AND kind='plan' AND purpose='daily' AND ${pendingPrimaryAssessmentSql})
          ORDER BY priority DESC,created_at,id LIMIT 1) AND status='queued' RETURNING *`,
      )
      .bind(
        berlinDay(now),
        client.id,
        hash,
        stamp,
        JSON.stringify(input.runner),
        JSON.stringify(input.runner),
        JSON.stringify(input.runner),
        JSON.stringify(input.runner),
        Number(measuredListeningAuthoring),
        stamp,
        ...kinds,
        ...purposes,
        ...triggers,
        stamp,
        vision,
        Number(input.capabilities?.includes('adaptive-plan') ?? false),
        Number(input.capabilities?.includes('local-grading') ?? false),
        Number(input.capabilities?.includes('adaptive-plan') ?? false),
        berlinDay(now),
        ...(client.learnerIds ? [JSON.stringify(client.learnerIds)] : []),
        ...(input.subjectIds ?? []),
        ...(input.jobId ? [input.jobId] : []),
        ...(input.excludeSubjectIds?.length ? [JSON.stringify(input.excludeSubjectIds)] : []),
        ...(kinds.includes('plan') ? [dailyJobCap(bindings)] : []),
        Number(supportsLanguagePlan),
        Number(supportsLanguageJourney),
        Number(supportsGoalAssignment),
        Number(!!supportsNotebookIntent),
      )
      .first<Job>();
    if (!job) break;
    try {
      const base = job.kind === 'plan'
        ? await buildPlanContext(db, job, environment, roadmapV2, tts, supportsLanguageScenario, bindings,
          bindings.LANGUAGE_RECALL_PAUSED !== 'true', supportsGoalAssignment && !input.textOnly ? internal.goalListenGrant : undefined, scopedAudio)
        : await buildAssessContext(db, job, environment, now);
      const scoped = internal.nativeProfileAuthor && client.id === openAiLeaseClientId && 'subjects' in base
        ? await guidedPlanSnapshot(db, bindings, job, base) : base;
      const context = internal.nativeProfileAuthor && client.id === openAiLeaseClientId && 'subjects' in scoped &&
        !Object.hasOwn(scoped,'learnProfileReceipt')
        ? await adaptFromWeeklyPractice(db,job,scoped,now) : scoped;
      // Scope may have changed between the atomic lease and context construction.
      if (!supportsSourceScope && 'ownedSourceIds' in context) {
        await db.prepare(`UPDATE ai_jobs SET status='queued',lease_count=lease_count-1,lease_token_sha256=NULL,lease_expires_at=NULL
          WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL`)
          .bind(job.id,job.lease_token_sha256).run();
        break;
      }
      if (job.assignment_protocol === 1 && (!('goalAssignment' in context) || !context.goalAssignment || context.subjects.length !== 1)) {
        await failLeasedJob(db, job, false, now, 'Sổ không còn đủ điều kiện soạn bài.');
        continue;
      }
      if (isClassifiedOpening(job) && (!('subjects' in context) || context.subjects.length !== 1 || !context.subjects[0]?.opening)) {
        await failLeasedJob(db, job, false, now, 'Sổ không còn chờ mở.');
        continue;
      }
      if (job.language_plan === 1 && (!('languagePlan' in context) || !context.languagePlan)) {
        await failLeasedJob(db, job, false, now, 'Sổ không còn đủ điều kiện giao bài theo kỹ năng.');
        continue;
      }
      const written = managedWrittenGuard(job, context, bindings.LEARN_ENGINE_REV2_ENABLED);
      const listening = 'subjects' in context ? managedListeningGuard(job,context,bindings.LEARN_ENGINE_REV2_LISTEN_ENABLED) : {sql:'1',bindings:[]};
      const changed = await db
        .prepare(`UPDATE ai_jobs SET context_snapshot=?,context_hash=?
          WHERE id=? AND status='leased' AND lease_token_sha256=? AND (${written.sql}) AND (${listening.sql})`)
        .bind(JSON.stringify(context), context.contextHash,job.id,hash,...written.bindings,...listening.bindings)
        .run();
      if (!changed.meta.changes) throw new ApiError(409, 'Lease đã thay đổi khi dựng ngữ cảnh.');
      jobs.push({
        jobId: job.id,
        ...(job.adaptive ? { adaptive: true } : {}),
        kind: job.kind,
        purpose: job.purpose,
        trigger: job.trigger,
        leaseToken: token,
        leaseExpiresAt: job.lease_expires_at,
        contextUrl: `/api/automation/v2/jobs/${job.id}/context`,
      });
    } catch (error) {
      if (error instanceof LegacyDailySourceSplit) {
        if (await splitLegacyDaily(db,bindings,job,now,hash) !== 'routed') break;
        continue;
      }
      if (error instanceof NotebookSourceHold) {
        const held = await holdNotebookPlan(db,job,error,now);
        if (!held && internal.retrySourceHold !== false)
          jobs.push(...await leaseJobs(db,client,{...input,jobId:job.id,max:1},environment,now,bindings,{...internal,retrySourceHold:false}));
        continue;
      }
      if (error instanceof AmbiguousRubricError) {
        await failLeasedJob(db, job, false, now, error.message);
        continue;
      }
      const fixedFailure = error instanceof AssessmentContextTooLarge;
      await db
        .prepare(
          "UPDATE ai_jobs SET status=CASE WHEN ?1 OR lease_count>=3 THEN 'failed' ELSE 'queued' END,finished_at=CASE WHEN ?1 OR lease_count>=3 THEN ?2 ELSE NULL END,lease_token_sha256=NULL,lease_expires_at=NULL,error='Không dựng được ngữ cảnh an toàn',updated_at=?2 WHERE id=?3 AND status='leased' AND lease_token_sha256=?4 AND apply_token IS NULL",
        )
        .bind(Number(fixedFailure), stamp, job.id, hash)
        .run();
      // Jobs already leased in this call must reach the runner, or they sit locked until the lease expires.
      if (!jobs.length) throw error;
      console.error('Lease stopped after a context failure:', error instanceof Error ? error.message : error);
      break;
    }
  }
  return jobs;
}
export async function leasedJob(db: EvidenceDb, client: AutomationClient, id: string, token: string | null, now = new Date(), allowFinished = false) {
  const job = await readJob(db, id);
  if (!job || job.lease_client_id !== client.id || !permits(client, job)) throw new ApiError(404, 'Không tìm thấy công việc.');
  if (!token || (await sha256Hex(token)) !== job.lease_token_sha256) throw new ApiError(401, 'Lease token không hợp lệ.');
  if (allowFinished && job.result_hash && job.outcome && ['succeeded','failed','cancelled'].includes(job.status)) return job;
  assertListeningLeaseAvailable(job);
  if (allowFinished && job.prepared_result_hash) return job;
  if (job.status !== 'leased' || !job.lease_expires_at || job.lease_expires_at <= now.toISOString() || job.expires_at <= now.toISOString())
    throw new ApiError(410, 'Lease đã hết hạn. Đọc lại trạng thái công việc.');
  return job;
}
export async function heartbeat(db: EvidenceDb, client: AutomationClient, id: string, token: string | null, now = new Date()) {
  const job = await leasedJob(db, client, id, token, now);
  const contextTime = await db.prepare('SELECT updated_at FROM ai_jobs WHERE id=?').bind(id).first<{ updated_at: string }>();
  // Heartbeats may not extend past the original lease's bound or the job expiry.
  const cap = new Date(Date.parse(contextTime!.updated_at) + (job.kind === 'plan' ? 120 : 30) * 60000).getTime();
  const expires = new Date(Math.min(cap, Date.parse(job.expires_at), now.getTime() + (job.kind === 'plan' ? 60 : 10) * 60000)).toISOString();
  await db
    .prepare("UPDATE ai_jobs SET lease_expires_at=? WHERE id=? AND status='leased' AND lease_token_sha256=?")
    .bind(expires, id, job.lease_token_sha256)
    .run();
  return { leaseExpiresAt: expires };
}

/** A dispute owns the human-review state. Batch this before the terminal job update. */
export function recheckEscalation(db: EvidenceDb, job: Job, minimumValidationFailures: number) {
  return db
    .prepare(
      `UPDATE disputes SET status='needs_human'
       WHERE id=? AND learner_id=? AND status='rechecking' AND EXISTS(
         SELECT 1 FROM ai_jobs WHERE id=? AND status='leased' AND lease_token_sha256=?
           AND apply_token IS NULL AND validation_failures>=?
       )`,
    )
    .bind(job.ref_id, job.learner_id, job.id, job.lease_token_sha256, minimumValidationFailures);
}

export async function failLeasedJob(db: EvidenceDb, job: Job, retryable: boolean, now = new Date(), reason = 'Runner báo thất bại', proveGoalPreSend = false) {
  const status = retryable && job.lease_count < 3 ? 'queued' : 'failed';
  const stamp = now.toISOString();
  // Mark the proof while holding the same native lease and checking the
  // counters in the failure UPDATE, never from an earlier counter read.
  const markPreSend = proveGoalPreSend && status==='failed';
  const failureReason = markPreSend ? `CASE WHEN openai_calls=0 AND assignment_call_serial=0
      AND speech_calls=0 AND validation_failures=0 AND outcome IS NULL AND result_hash IS NULL
      AND ${goalKnowledgeDailySql('ai_jobs')} AND (${goalDailyParentKeySql('ai_jobs')})
      THEN '${goalPreSendDiagnostic}' ELSE ? END` : '?';
  // Runner text may contain answers or credentials.
  const update = db
    .prepare(
      `UPDATE ai_jobs SET status=?,error=${failureReason},updated_at=?,finished_at=?,lease_token_sha256=NULL,lease_expires_at=NULL WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)`,
    )
    .bind(status, reason, stamp, status === 'failed' ? stamp : null, job.id, job.lease_token_sha256);
  const changed = status === 'failed' && job.purpose === 'recheck'
    ? (await db.batch([recheckEscalation(db, job, 0), update]) as { meta: { changes?: number } }[])[1]
    : await update.run();
  if (!changed.meta.changes) throw new ApiError(409, 'Lease vừa thay đổi.');
  return { status };
}
