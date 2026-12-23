import {runStagingRetirementCanary} from '../lib/audio/staging-retirement-canary.ts';
import {runScopedR2Retirement} from '../lib/audio/scoped-retirement-r2.ts';
import tutorPrompt from '../integrations/runner-prompts/tutor.md?raw';
export { SpeakingCallRoom } from './speaking-call';
import planPrompt from '../integrations/runner-prompts/plan-request.md?raw';
import assessPrompt from '../integrations/runner-prompts/assess-openai.md?raw';
import recheckPrompt from '../integrations/runner-prompts/assess-recheck.md?raw';
import { consumeOpenAi, redispatchOpenAi } from './openai-queue';
import { checkNightlyCoverage } from '../lib/roadmap/coverage';
import { berlinDay } from '../lib/daily-policy';
import handler from "vinext/server/fetch-handler";
import { standaloneRequestGuard } from "./worker-boundary";
import { createStoredBackup } from "../lib/backup-store";
import { berlinBackupDay, isBerlinBackupTime } from "../lib/backup-schedule.mjs";

import { expireAttachments, recoverSkillsTick, refreshSkills } from "../lib/learner-model/nightly";
import { assessmentMaintenanceCron } from "../lib/learner-model/skill-schedule.mjs";
import { queueDaily, recoverInitialPlans, recoverFailedPreparedDaily, recoverDailyFromSnapshot } from "../lib/ai-jobs/queue";
import { seedOwnerFirstSpeak } from "../lib/speaking/first-speak";
import { enqueueCalibration } from '../lib/calibration/jobs';
import { isBerlinCalibrationTime } from '../lib/calibration-schedule.mjs';
import { isBerlinKnowledgeWeeklyTime } from '../lib/knowledge/weekly-schedule.mjs';
import { runWeeklyKnowledgeMaintenance } from '../lib/knowledge/weekly';
import { runWeeklyAiReferences } from '../lib/knowledge/weekly-ai-references';
import { isBerlinPlanTime } from "../lib/plan-schedule.mjs";
import { applyPreparedDaily } from '../lib/ai-jobs/result';
import { beginDailyCron, finishDailyCron, reconcileDailyCron, canRecoverDaily } from '../lib/ai-jobs/daily-journal';
import { aiSubjects } from '../lib/ai-controls';
import { maintainJobs } from "../lib/ai-jobs/lease";
import { sendAlertDigest, sendPendingNightlyAlertDigest } from "../lib/alerts";
import directMcp from './direct-mcp-worker';
import {isDirectMcpRoute, isMcpAccountSignIn} from './mcp-routing';
import {householdGuard, householdMode} from '../lib/household';
import {tutorSprite} from '../lib/tutor/sprite';
import { goalBankRenderRoute } from '../lib/qa/goal-bank-render';
import { goalBankPublishRoute } from '../lib/qa/goal-bank-publish';

import { learnProfilePin } from '../lib/subjects/learn-profile-scope';
import { reviewWeeklyLearnProfile } from '../lib/subjects/learn-profile';
import { refreshCanonicalNotebookProfiles } from '../lib/subjects/canonical-profile-weekly';
import { recordSharedWeeklyProgress } from '../lib/subjects/shared-profile-progress-weekly';

const berlinHour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" });

/** Each step runs on its own, so one failure (daily cap, CPU, D1) never skips the steps after it. */
async function runSteps(steps: [string, () => Promise<unknown>][]) {
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      console.error(`Scheduled step ${name} failed:`, error instanceof Error ? error.message : error);
    }
  }
}

/**
 * Plans run at Berlin midnight; maintenance and the 03:00 backup stay separate.
 */
function hub2Steps(db: D1Database, env: Cloudflare.Env, at: Date): [string, () => Promise<unknown>][] {
  if(at.getUTCMinutes()!==0)return [];
  switch (berlinHour.format(at)) {
    case "00":
      return isBerlinPlanTime(at)?[["daily plans", async () => {
        let journal=false;
        try { await beginDailyCron(db,env,at); journal=true; }
        catch(error) { console.error('Daily check snapshot failed:',error instanceof Error ? error.message : error); }
        let failed=false;
        try { const prepared=await applyPreparedDaily(db,at,env.AI_PRICE_TABLE,env.UPLOADS,env.OPENAI_API_KEY && env.UPLOADS ? await aiSubjects(db,env,true) : [],env,{textRecoveryReady:env.OPENAI_ENABLED==='true' && !!env.OPENAI_API_KEY,goalListen:env,managedEngineIssuance:env.LEARN_ENGINE_REV2_ENABLED,managedListeningIssuance:env.LEARN_ENGINE_REV2_LISTEN_ENABLED}); failed ||= !!prepared.failed; }
        catch(error) { failed=true; console.error('Apply prepared plans failed:',error instanceof Error ? error.message : error); }
        try { await maintainJobs(db,at); }
        catch(error) { failed=true; console.error('Maintain jobs failed:',error instanceof Error ? error.message : error); }
        try { const queued=await queueDaily(db,env,at); failed ||= !!queued.failed; }
        catch(error) { failed=true; console.error('Queue daily plans failed:',error instanceof Error ? error.message : error); }
        if(journal) await finishDailyCron(db,at,failed).catch(()=>console.error('Daily check status not saved.'));
        if(journal) await reconcileDailyCron(db,at,env.UPLOADS).catch(()=>console.error('Daily check could not be verified.'));
      }], ["check roadmap sources", () => checkNightlyCoverage(db, berlinDay(at))]]:[];
    case "04":
      return [["refresh skills", () => refreshSkills(db, at)], ["expire attachments", () => expireAttachments(db, at)]];
    case "05":
      return [["refresh skills", () => refreshSkills(db, at)]];
    case "06":
      return [["maintain jobs", () => maintainJobs(db, at)], ["alert digest", () => sendAlertDigest(db, env, at)]];
    default:
      return [];
  }
}

export default {
  queue(batch: MessageBatch<{ jobId?: string; tutorTurnId?: string; calibrationJobId?: string }>, env: Cloudflare.Env) {
    return consumeOpenAi(batch, env, (kind, purpose) =>
      kind === 'plan' ? planPrompt : purpose === 'recheck' ? assessPrompt + '\n\n' + recheckPrompt : assessPrompt, fetch, tutorPrompt);
  },
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
    const guarded = standaloneRequestGuard(request, env);
    if (guarded) return guarded;
    const direct = isDirectMcpRoute(request) || (householdMode(env) && isMcpAccountSignIn(request));
    // MCP/OAuth keeps its own token and account checks, independent of the household profile.
    if (direct) return directMcp.fetch(request, env as Parameters<typeof directMcp.fetch>[1], !!householdMode(env));
    const household = await householdGuard(request, env);
    if (household) return household;
    const goalBankRender = await goalBankRenderRoute(request, env);
    if (goalBankRender) return goalBankRender;
    const goalBankPublish = await goalBankPublishRoute(request, env);
    if (goalBankPublish) return goalBankPublish;
    if (new URL(request.url).pathname.startsWith('/api/tutor/sprite/')) {
      if (!householdMode(env)) return new Response(null, {status: 404});
      return tutorSprite(request, env.UPLOADS);
    }
    return handler.fetch(request, env, ctx);
  },
  scheduled(controller: ScheduledController, env: Cloudflare.Env, ctx: ExecutionContext) {
    const scheduledAt = new Date(controller.scheduledTime);
    if(env.ENVIRONMENT==='staging'&&env.STAGING_AUDIO_RETIREMENT_QA)ctx.waitUntil(runStagingRetirementCanary(env,new Date()).then(result=>console.info({event:'staging_audio_retirement_qa',...result})).catch(()=>console.error({event:'staging_audio_retirement_qa',status:'held'})));
    if (controller.cron === assessmentMaintenanceCron && scheduledAt.getUTCMinutes() % 5 === 2) {
      const db = env.DB;
      if (db) ctx.waitUntil(runSteps([['recover submission skill state', () => recoverSkillsTick(db, scheduledAt)]]));
      return;
    }
    if (controller.cron === '*/5 * * * *' || controller.cron === assessmentMaintenanceCron) {
      ctx.waitUntil(redispatchOpenAi(env, scheduledAt));
      const db = env.DB;
      if (db) {
        ctx.waitUntil(recoverInitialPlans(db, env, scheduledAt));
        // A temporary D1 or storage failure at midnight must not strand a prepared plan until tomorrow.
        if(!isBerlinPlanTime(scheduledAt))
          ctx.waitUntil((async () => {
            const actual=new Date();
            if(!await canRecoverDaily(db,scheduledAt,actual)) return;
            await applyPreparedDaily(db, actual, env.AI_PRICE_TABLE, env.UPLOADS,
              env.OPENAI_API_KEY && env.UPLOADS ? await aiSubjects(db, env, true) : [], env, { textRecoveryReady: env.OPENAI_ENABLED === 'true' && !!env.OPENAI_API_KEY, goalListen: env, managedEngineIssuance: env.LEARN_ENGINE_REV2_ENABLED, managedListeningIssuance: env.LEARN_ENGINE_REV2_LISTEN_ENABLED });
            await recoverFailedPreparedDaily(db,env,actual);
            await recoverDailyFromSnapshot(db,env,actual);
            await reconcileDailyCron(db,actual,env.UPLOADS);
            await sendPendingNightlyAlertDigest(db,env,actual);
          })());
        // Owner pilot only and default off: after the midnight writer, one first Speak for the exact book.
        if(!isBerlinPlanTime(scheduledAt) && env.SPEAKING_OWNER_FIRST_SPEAK)
          ctx.waitUntil(seedOwnerFirstSpeak(db,env,new Date())
            .then(result=>{ if (result.status==='saved') console.log('Owner first Speak saved.'); })
            .catch(()=>console.error('Owner first Speak not saved.')));
        if (isBerlinCalibrationTime(scheduledAt))
          ctx.waitUntil(enqueueCalibration(db, env, 'weekly:' + berlinDay(scheduledAt), scheduledAt));
      }
      if (db && env.NOTEBOOK_CANONICAL_PROFILE_WEEKLY === '1' && isBerlinKnowledgeWeeklyTime(scheduledAt)) {
        ctx.waitUntil(refreshCanonicalNotebookProfiles(db,scheduledAt,{enabled:true,sharedHousehold:!!householdMode(env),householdLegacyIds:env.HOUSEHOLD_LEGACY_PROFILE_IDS})
          .catch(() => console.error({ event:'canonical_profile_weekly',status:'unconfirmed' })));
      }
      if (db && householdMode(env) && env.NOTEBOOK_SHARED_PROFILE_SNAPSHOT === '1' && isBerlinKnowledgeWeeklyTime(scheduledAt)) {
        ctx.waitUntil(recordSharedWeeklyProgress(db,scheduledAt,{enabled:true,sharedHousehold:true,householdLegacyIds:env.HOUSEHOLD_LEGACY_PROFILE_IDS})
          .catch(() => console.error({ event:'shared_profile_weekly_snapshot',status:'unconfirmed' })));
      }
      if (db && learnProfilePin(env) && env.NOTEBOOK_LEARN_PROFILE_WEEKLY === '1' &&
          isBerlinKnowledgeWeeklyTime(scheduledAt)) {
        ctx.waitUntil(reviewWeeklyLearnProfile(db, env, scheduledAt)
          .catch(() => console.error({ event: 'learn_profile_weekly', status: 'unconfirmed' })));
      }
      if (db && env.LH_WEEKLY_AI_REFERENCES === 'true' && isBerlinKnowledgeWeeklyTime(scheduledAt)) {
        ctx.waitUntil(runWeeklyAiReferences(db, scheduledAt, undefined, undefined, env)
          .catch(() => console.error('Weekly AI reference collection failed.')));
      }
      // Sunday Knowledge: local catalogue; explicitly entitled public metadata lookup is independently gated.
      const catchUpDeliveredAt = env.ENVIRONMENT === 'production' && controller.cron === assessmentMaintenanceCron
        ? new Date()
        : undefined;
      if (isBerlinKnowledgeWeeklyTime(scheduledAt, catchUpDeliveredAt)) {
        const event = { event: 'knowledge_weekly', scheduledAt: scheduledAt.toISOString() };
        if (db) {
          ctx.waitUntil(runWeeklyKnowledgeMaintenance(db, scheduledAt, {
            permitNotebookRotationWrites:env.LH_WEEKLY_NOTEBOOK_SOURCE_ROTATION==='true',
            permitPublicDiscovery:env.LH_WEEKLY_PUBLIC_DISCOVERY_PROPOSALS==='true',
            permitVersionedPublicFeeds:env.LH_WEEKLY_VERSIONED_PUBLIC_FEEDS==='true',
          })
            .then(result => {
              const { status } = result;
              if (status === 'skipped' && result.current === 'verified') return;
              if (status === 'failed' || status === 'claim_unconfirmed') console.error({ ...event, status });
              else console.info({ ...event, status });
            })
            .catch(() => console.error({ ...event, status: 'unexpected_error' })));
        } else {
          console.error({ ...event, status: 'missing_d1' });
        }
      }
      return;
    }
    if (env.DB) {
      const steps = hub2Steps(env.DB, env, scheduledAt);
      if (steps.length) ctx.waitUntil(runSteps(steps));
    }
    if (scheduledAt.getUTCMinutes()!==0||!isBerlinBackupTime(scheduledAt)) return;
    if (!env.DB || !env.BUCKET) throw new Error("Staging backup requires D1 and R2 bindings.");

    const day = berlinBackupDay(scheduledAt),db=env.DB,bucket=env.BUCKET;
    ctx.waitUntil((async()=>{
      // A prior long retirement may already have removed one component.
      // Reconcile only an existing protected dispatch before the next backup;
      // never admit a new deletion without today's successful backup.
      if(env.LEARN_SCOPED_AUDIO_RETIREMENT==='1')await runScopedR2Retirement(env,new Date(),()=>new Date(),true);
      return createStoredBackup(db,bucket, {
      environment: env.ENVIRONMENT ?? "unknown",
      deploymentId: env.DEPLOYMENT_ID ?? "learning-hub",
      createdBy: "system:scheduled",
      now: scheduledAt,
      backupId: `daily-${day}`,
      audioUploads: env.UPLOADS,
    });})().then(async verified=>{
      if(env.LEARN_SCOPED_AUDIO_RETIREMENT!=='1'||verified.retentionWarning)return;
      const result=await runScopedR2Retirement(env);
      console.info({event:'scoped_audio_retirement',...result});
    }));
  },
};
