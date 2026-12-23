import { OriginalAudioMissing } from '../audio/lesson.ts';
import { isDailyReplacement, isMarkedDailyReplacement, ordinaryMeasuredParentSql, preparedSpeechBookSql, ordinaryReplacementSql } from './daily-timeout.ts';
import { isGoalTimeoutChild } from './goal-timeout.ts';
import { assertListeningLeaseAvailable, extendedListeningWriteSql, heldListeningAuthoringSql, holdsListeningLease, isMeasuredListeningLease, listeningAuthoringHeldMessage, measuredListeningAuthoring } from '../audio/listening-authoring.ts';
import { exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';
import { originalsCurrentSql, originalsPresent, type OriginalSet } from '../audio/listening-original-voices.ts';
import type { AudioReadBucket } from '../audio/content-receipt.ts';
import { managedListeningAssessmentGuard, managedListeningGuard } from './managed-listening.ts';
import { assertWeeklyPracticeCurrent,weeklyPracticeStatement } from './weekly-profile.ts';
import { learnProfileAuthorGuard } from './learn-profile-author.ts';
import type { BriefBindings } from '../subjects/learn-profile-scope.ts';
import { isClassifiedOpening } from '../subjects/intent.ts';
import { latestPendingAttemptSql } from './assessment-status.ts';
import { berlinDay } from '../daily-policy.ts';
import {checkCoverage} from '../roadmap/coverage.ts';
import {assertJobKnowledgeScope, JobKnowledgeChanged, jobKnowledgeAllowedSql, planSourcesAllowedSql, jobGapStatements} from '../knowledge/service.ts';
import { estimateCost } from './cost.ts';
import { planResult, assessResult, type PlanContext, type AssessContext } from '../contracts/ai-common.ts';
import type { Job } from './context/common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { ApiError } from '../api-error.ts';
import { sha256Hex, type AutomationClient } from '../auth/automation.ts';
import { canonical } from './context/common.ts';
import { failLeasedJob, leasedJob, readJob, recheckEscalation } from './lease.ts';
import { prepareLanguagePlan } from './apply/language-plan.ts';
import { errorRevisitVariantFor, errorRevisitWrites, ordinaryRevisitDraft } from './error-revisit.ts';
import { isTransferPilot } from './transfer-pilot-cases.ts';
import { transferWitnessVersion } from './transfer-witness.ts';
import { readTransferConsent, transferPilotPin, type TransferPilotBindings } from './transfer-consent.ts';
import { dueLanguageRecall } from './language-recall.ts';
import { preparePlan } from './apply/plan.ts';
import { prepareAssess } from './apply/assess.ts';
import { deriveAssessScores } from './apply/derive-score.ts';
import { prepareRecheck } from './apply/recheck.ts';
import { recomputeSkill } from '../learner-model/recompute.ts';
import { assertDailyContext, dailyContextGuard, DailyContextChanged, finishStalePreparedDaily } from './daily-context.ts';
import { schemaIssueMessage } from '../contracts/schema-issue.ts';
import { ambiguousRubricMessage, hasAmbiguousRubric } from './apply/rubric.ts';
import type { SpeakingBindings } from '../speaking/store.ts';
import { goalAudioMissing, goalListenGuard, goalListenGuardCurrent, readGoalListenProof, type GoalListenBindings } from './goal-listen.ts';
import { assertManagedExtraCurrent, assertManagedWrittenCurrent, managedExtraGuard, managedWrittenGuard } from './managed-engine.ts';

type RevisitBindings = SpeakingBindings & TransferPilotBindings & { LANGUAGE_RECALL_PAUSED?: string };

export async function applyResult(
  db: EvidenceDb,
  client: AutomationClient,
  id: string,
  leaseToken: string | null,
  input: unknown,
  dryRun = false,
  now = new Date(),
  priceTable?: string,
  audioBucket?: AudioReadBucket,
  ttsSubjectIds: readonly string[] = [],
  options: { textRecoveryReady?: boolean; internalPreparedJob?: Job & {result?:string}; checkDailyContext?: boolean; speaking?: RevisitBindings; goalListen?: GoalListenBindings; skipErrorRevisit?: boolean; profileAuthor?: BriefBindings; managedEngineIssuance?: string; managedExtraIssuance?: string; managedListeningIssuance?: string; goalTimeoutAuthorized?: () => boolean } = {},
) {
  const { internalPreparedJob } = options;
  const job = internalPreparedJob ?? await leasedJob(db, client, id, leaseToken, now, true),
    hash = await sha256Hex(canonical(input));
  assertListeningLeaseAvailable(job);
  const goalAssignment = job.assignment_protocol === 1;
  if (!internalPreparedJob && job.prepared_result_hash) {
    if (job.prepared_result_hash !== hash) throw new ApiError(409, 'Job đã được soạn với kết quả khác.');
    return { status: 200, outcome: { prepared: true }, replayed: true };
  }
  if (job.result_hash && job.outcome && ['succeeded','failed','cancelled'].includes(job.status)) {
    if (job.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
    return { status: 200, outcome: JSON.parse(job.outcome!), replayed: true };
  }
  const recoveringGoalTimeout = isGoalTimeoutChild(job);
  if (recoveringGoalTimeout && (internalPreparedJob || !options.goalTimeoutAuthorized?.())) throw new DailyContextChanged();
  const context = JSON.parse(job.context_snapshot!) as PlanContext | AssessContext;
  const planContext = 'subjects' in context ? context : null;
  const assessSnapshot = 'subjects' in context ? null : context;
  const managedAudio = planContext ? managedListeningGuard(job,planContext,options.managedListeningIssuance)
    : managedListeningAssessmentGuard(job,assessSnapshot!);
  if (managedAudio.sql !== '1' &&
      !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND (${managedAudio.sql})`).bind(id,...managedAudio.bindings).first()) {
    // A competing identical writer can finish while this caller checks the live grant.
    const current = !internalPreparedJob && await readJob(db,id);
    if (current && current.result_hash && current.outcome && ['succeeded','failed','cancelled'].includes(current.status)) {
      if (current.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
      return { status:200, outcome:JSON.parse(current.outcome), replayed:true };
    }
    if (planContext) throw new DailyContextChanged();
    throw new ApiError(409, 'Sổ hoặc quyền của lượt nghe vừa thay đổi.');
  }
  if (planContext?.managedEngineExtra) {
    try { await assertManagedExtraCurrent(db,job,planContext,options.managedExtraIssuance); }
    catch (error) {
      const current = await readJob(db, id);
      if (!current?.outcome || !current.result_hash) throw error;
      if (current.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
      return { status: 200, outcome: JSON.parse(current.outcome), replayed: true };
    }
  }
  await assertJobKnowledgeScope(db,job);
  await assertWeeklyPracticeCurrent(db,job,now);
  try { await assertManagedWrittenCurrent(db,job,context,options.managedEngineIssuance); }
  catch (error) {
    const current = await readJob(db, id);
    if (!current?.outcome || !current.result_hash) throw error;
    if (current.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
    return { status: 200, outcome: JSON.parse(current.outcome), replayed: true };
  }
  const written = managedWrittenGuard(job,context,options.managedEngineIssuance);
  const preparingDaily = !internalPreparedJob && !recoveringGoalTimeout && job.kind === 'plan' && job.purpose === 'daily' &&
    (job.ref_id || job.journey_version===1) && job.learning_day > berlinDay(now);
  const profileGuard = learnProfileAuthorGuard(job, options.profileAuthor);
  if (profileGuard.sql !== '1' && (internalPreparedJob || preparingDaily ||
      !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${profileGuard.sql}`)
        .bind(id, ...profileGuard.bindings).first()))
    throw new ApiError(409, 'Quyền dùng đề xuất cách luyện hoặc bước học vừa thay đổi.');
  const ordinaryReplacement = isMarkedDailyReplacement(job) || (!options.checkDailyContext &&
    isDailyReplacement(job) && job.language_plan===0 && !goalAssignment &&
    !!await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${ordinaryReplacementSql('ai_jobs')}`).bind(id).first());
  const checkDailyContext = job.kind === 'plan' && job.purpose === 'daily' &&
    (preparingDaily || internalPreparedJob || options.checkDailyContext || ordinaryReplacement || job.language_plan === 1 || goalAssignment);
  if (checkDailyContext) {
    try { await assertDailyContext(db, job); }
    catch (error) {
      if (!internalPreparedJob) {
        const current = await readJob(db, id);
        const committedHash = current?.prepared_result_hash ?? (current?.outcome ? current.result_hash : null);
        if (committedHash) {
          if (committedHash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
          return {status:200,outcome:current?.prepared_result_hash ? {prepared:true} : JSON.parse(current!.outcome!),replayed:true};
        }
      }
      throw error;
    }
  }
  if (job.kind === 'assess') {
    const snapshot = assessSnapshot!;
    if (hasAmbiguousRubric(snapshot.attempts, job.purpose === 'recheck')) {
      if (!dryRun) await failLeasedJob(db, job, false, now, ambiguousRubricMessage);
      return { status: 422, errors: [{ path: '/grades', code: 'rubric_identity', message: ambiguousRubricMessage }] };
    }
    if (job.purpose === 'submission')
      input = deriveAssessScores(input, snapshot, code => console.info(JSON.stringify({component:'assess',jobId:id,event:'assess_cleanup',code})));
  }
  const goalListen = goalAssignment ? await readGoalListenProof(db, job, input, options.goalListen) : {};
  const parsed = (job.kind === 'plan' ? planResult : assessResult).safeParse(input);
  let extendedListening = false;
  if (parsed.success && 'subjects' in parsed.data) {
    const result = parsed.data;
    const drafts = [
      ...result.subjects.flatMap(subject=>[subject.primaryLesson,subject.reviewSet]),
      ...result.explorations.map(entry=>entry.lesson),
      ...(result.languagePlan?.assignments ?? []).flatMap(entry=>entry.type==='reader' ? [entry.lesson] : []),
    ];
    extendedListening = drafts.some(draft=>draft?.items.some(item=>item.audio && exceedsLegacyListeningLimit(item.audio)));
    // An empty speech allowlist alone can also mean a transient provider outage.
    if (extendedListening && internalPreparedJob && options.textRecoveryReady && audioBucket?.get &&
        job.language_plan === 0 && job.assignment_protocol === 0 && job.purpose === 'daily' &&
        job.trigger === 'scheduled' && !isDailyReplacement(job) && isMeasuredListeningLease(job) &&
        job.lease_client_id === openAiLeaseClientId && !planContext?.managedEngineListening &&
        planContext?.subjects[0]?.framework?.key === 'de-cefr' && job.subject_id &&
        !ttsSubjectIds.includes(job.subject_id) &&
        await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${revokedPreparedSql}`).bind(id).first())
      return {status:422,errors:[{code:'prepared_tts_off',path:'/subjects',message:'Đã tắt giọng đọc.'}]};
    if (extendedListening && (!isMeasuredListeningLease(job) || job.lease_client_id !== openAiLeaseClientId ||
        !job.subject_id || !ttsSubjectIds.includes(job.subject_id)))
      throw new ApiError(409,listeningAuthoringHeldMessage);
  }
  // An unavailable binding is not evidence that a stored voice disappeared.
  if (extendedListening && internalPreparedJob && job.language_plan === 0 && !audioBucket?.get)
    throw new ApiError(409,listeningAuthoringHeldMessage);
  const originals: OriginalSet = new Map();
  let issues = parsed.success ? [] : parsed.error.issues.map((e) => ({
    path: '/' + e.path.join('/'), code: 'schema', message: job.kind === 'plan' ? schemaIssueMessage(e) : e.message,
  }));
  if (parsed.success && parsed.data.contextHash !== job.context_hash) throw new ApiError(409, 'Ngữ cảnh không khớp lease.');
  const wrongContract = parsed.success && goalAssignment !== ('goalAssignment' in parsed.data && Boolean(parsed.data.goalAssignment));
  if (wrongContract) issues = [{path:'/goalAssignment',code:'goal_protocol',message:'Kết quả không khớp hợp đồng của lượt soạn.'}];
  if (goalListen.issue) issues = [goalListen.issue];
  const token = (goalAssignment ? 'goal-v1:' : '') + crypto.randomUUID();
  const prepareAssignment = (result: typeof planResult._output) => job.language_plan === 1
    ? prepareLanguagePlan(db,job,planContext!,result,token,now,audioBucket,options.speaking ?? {},originals)
    : preparePlan(db,job,planContext!,result,token,now,false,audioBucket,ttsSubjectIds,goalListen.proof?.reference,options.speaking ?? {},originals);
  let prepared = parsed.success && !wrongContract && !goalListen.issue
    ? 'subjects' in parsed.data
      ? await prepareAssignment(parsed.data)
      : job.purpose === 'recheck'
        ? await prepareRecheck(db, job, assessSnapshot!, parsed.data, token, now)
        : await prepareAssess(db, job, assessSnapshot!, parsed.data, token, now)
    : null;
  let revisitWrites: ReturnType<typeof errorRevisitWrites> | undefined;
  let revisitReason = 'omitted';
  if (planContext?.errorRevisitTarget && parsed.success && 'subjects' in parsed.data && prepared && !prepared.errors.length) {
    const target = planContext.errorRevisitTarget;
    const transfer = isTransferPilot(target.reviewedCase);
    const consent = transfer ? await readTransferConsent(db,transferPilotPin(options.speaking, job.learner_id, job.subject_id)) : undefined;
    const pilotNoAction = transfer && parsed.data.subjects.length === 1 &&
      (parsed.data.subjects[0].action === 'no_action' || !consent ||
        options.speaking?.LANGUAGE_RECALL_PAUSED === 'true');
    const ordinary = pilotNoAction
      ? {draft:{...parsed.data, goalAssignment:{protocol:1 as const,scenario:null}, errorRevisit:undefined, subjects:[{
        ...parsed.data.subjects[0], action:'no_action' as const, primaryLesson:null, primarySourceIds:[], reason:'Chưa có bài phù hợp để giao.',
        progressSummary:planContext.subjects[0].progressSummary,
        skillChanges:[],masteryProposals:[],requestsHandled:[],roadmap:undefined,roadmapChanges:undefined,
        openingSteps:undefined,notebookSetup:undefined,
      }]}, practice:[]}
      : await ordinaryRevisitDraft(db,job,parsed.data,planContext,target);
    // The entire draft was authored with the reviewed prompts and answers in
    // scope. A draft we cannot render safely may not become ordinary content.
    if (ordinary) prepared = await prepareAssignment(ordinary.draft);
    if (!ordinary || prepared.errors.length) {
      prepared.errors.push({path:'/errorRevisit',code:'revisit_fallback',
        message:'Lượt hỏi lại cần bài kỹ năng văn bản phù hợp với mẫu đã kiểm tra.'});
    } else {
      revisitReason = parsed.data.errorRevisit ? 'incompatible_or_stale' : 'omitted';
      if (transfer && !consent) revisitReason = 'paused';
      else if (options.skipErrorRevisit) revisitReason = 'changed_during_write';
      else if (options.speaking?.LANGUAGE_RECALL_PAUSED === 'true') revisitReason = 'paused';
      else if (!pilotNoAction && parsed.data.errorRevisit) {
        const revisit = await errorRevisitVariantFor(db,job,planContext,parsed.data,ordinary.practice,consent);
        if (revisit) {
          const variant = await prepareAssignment(revisit.draft);
          if (!variant.errors.length) {
            prepared = variant;
            revisitWrites = errorRevisitWrites(db,job,token,revisit);
          }
        }
      }
    }
  }
  let skippedRoadmap = false;
  if(!goalAssignment&&parsed.success&&job.kind==='plan'&&job.purpose==='request'&&prepared&&'outcomes' in prepared){
    const context=JSON.parse(job.context_snapshot!) as PlanContext;
    const optionalEdits=context.adaptive?.roadmapTask==='none';
    const rejectedReplan=context.adaptive?.roadmapTask==='replan'&&prepared.errors.length>0&&prepared.errors.every(issue=>
      issue.code==='roadmap'&&/^\/subjects\/\d+\/roadmapChanges$/.test(issue.path));
    if(context.roadmapProtocol===2&&(rejectedReplan||optionalEdits&&prepared.errors.some(issue=>
      /^\/subjects\/\d+\/(roadmapChanges|openingSteps|skillChanges)(\/|$)/.test(issue.path)))){
      const result=parsed.data as typeof planResult._output;
      const subjects=result.subjects.map(subject=>{
        const copy={...subject,skillChanges:[]};
        delete copy.roadmapChanges;
        delete copy.openingSteps;
        return copy;
      });
      // A rejected replan stays pending. The lesson still has to pass its original context and target checks.
      prepared=await preparePlan(db,job,context,{...result,subjects},token,now,rejectedReplan,audioBucket,ttsSubjectIds,undefined,{},originals);
      skippedRoadmap=true;
    }
  }
  if (prepared) issues = prepared.errors;
  if (issues.length) {
    if (!internalPreparedJob) {
      const current = await readJob(db, id);
      const committedHash = current?.prepared_result_hash ?? (current?.outcome ? current.result_hash : null);
      if (committedHash) {
        if (committedHash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
        return { status: 200, outcome: current?.prepared_result_hash ? {prepared:true} : JSON.parse(current!.outcome!), replayed: true };
      }
    }
    // A dry run is how a runner checks its draft; only real submissions count toward the 3-strike limit.
    if (dryRun || internalPreparedJob) return { status: 422, errors: issues };
    const recordFailure = db
      .prepare(
        "UPDATE ai_jobs SET validation_failures=validation_failures+1,status=CASE WHEN validation_failures>=2 THEN 'failed' ELSE status END,error='Kết quả chưa qua kiểm tra',finished_at=CASE WHEN validation_failures>=2 THEN ? ELSE finished_at END WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)",
      )
      .bind(now.toISOString(), id, job.lease_token_sha256);
    const changed = job.purpose === 'recheck'
      ? (await db.batch([recheckEscalation(db, job, 2), recordFailure]) as {meta:{changes?:number}}[])[1].meta.changes
      : (await recordFailure.run()).meta.changes;
    if (!changed) {
      const current = await readJob(db, id);
      const committedHash = current?.prepared_result_hash ?? (current?.outcome ? current.result_hash : null);
      if (committedHash) {
        if (committedHash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
        return { status: 200, outcome: current?.prepared_result_hash ? {prepared:true} : JSON.parse(current!.outcome!), replayed: true };
      }
      throw new ApiError(409, 'Lease hoặc dữ liệu vừa thay đổi; đọc lại job.');
    }
    return { status: 422, errors: issues };
  }
  if (!prepared || !parsed.success) throw new Error('Missing prepared result.');
  const listenGuard = goalListenGuard(job, goalListen.proof, options.goalListen);
  const lostGoalAudio = async () => goalListen.proof && !await goalListenGuardCurrent(db, job, listenGuard)
    ? { status: 422, errors: [goalAudioMissing(goalListen.proof.path)] }
    : null;
  const rereadGoalAudioCommit = async () => {
    if (!goalListen.proof) return null;
    const current = await readJob(db, id);
    if (!internalPreparedJob && current?.prepared_result_hash) {
      if (current.prepared_result_hash !== hash) throw new ApiError(409, 'Job đã được soạn với kết quả khác.');
      return { status: 200, outcome: { prepared: true }, replayed: true };
    }
    if (current?.result_hash && current.outcome && ['succeeded','failed','cancelled'].includes(current.status)) {
      if (current.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
      return { status: 200, outcome: JSON.parse(current.outcome), replayed: true };
    }
    return null;
  };
  const expected = canonical([...originals.values()].sort((a,b)=>a.hash.localeCompare(b.hash)));
  const fingerprint = extendedListening ? await sha256Hex(expected) : null;
  const missingPreparedAudio = () => {
    if (job.language_plan !== 1) throw new OriginalAudioMissing();
    return {status:422,errors:[{path:'/languagePlan/assignments',
      code:'language_audio_missing',message:'Chưa xác nhận đủ hai bản âm thanh.'}]};
  };
  if (extendedListening && internalPreparedJob &&
      JSON.parse(internalPreparedJob.result ?? '{}').originalsFingerprint !== fingerprint)
    return missingPreparedAudio();
  const extendedGuard = extendedListening ? `(${extendedListeningWriteSql}) AND ${originalsCurrentSql}
    ${internalPreparedJob ? "AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=ai_jobs.id AND json_extract(p.result,'$.originalsFingerprint')=?)" : ''}` : '1';
  const originalBindings = fingerprint ? [expected,...(internalPreparedJob ? [fingerprint] : [])] : [];
  const checkObjects = async () => {
    if (extendedListening && !await originalsPresent(audioBucket,originals))
      throw new ApiError(409,listeningAuthoringHeldMessage);
  };
  if (dryRun) {
    const lost = await lostGoalAudio();
    return lost ? await rereadGoalAudioCommit() ?? lost : { status: 200, outcome: { dryRun: true, validated: true }, replayed: false };
  }
  const dailyGuard = job.kind==='plan' && job.purpose==='daily' ? dailyContextGuard(job,true) : {sql:'1=1',bindings:[]};
  if (preparingDaily) {
    if ('outcomes' in prepared && prepared.outcomes.some(o => o.status === 'stale')) {
      const current=await readJob(db,id);
      const committedHash=current?.prepared_result_hash ?? (current?.outcome ? current.result_hash : null);
      if(committedHash) {
        if(committedHash!==hash) throw new ApiError(409,'Job đã hoàn tất với kết quả khác.');
        return {status:200,outcome:current?.prepared_result_hash ? {prepared:true} : JSON.parse(current!.outcome!),replayed:true};
      }
      throw new DailyContextChanged();
    }
    const insert = db.prepare(`INSERT OR IGNORE INTO prepared_daily_plans(job_id,result,result_hash,created_at)
      SELECT id,?,?,? FROM ai_jobs WHERE id=? AND status='leased' AND lease_token_sha256=? AND lease_expires_at>? AND expires_at>?
        AND apply_token IS NULL AND ${planSourcesAllowedSql} AND ${dailyGuard.sql} AND ${listenGuard.sql}
        AND (${written.sql}) AND (${managedAudio.sql}) AND (${extendedGuard})`)
      .bind(JSON.stringify(fingerprint ? {originalsFingerprint:fingerprint,input} : input), hash, now.toISOString(), id, job.lease_token_sha256, now.toISOString(), now.toISOString(),
        ...dailyGuard.bindings, ...listenGuard.bindings, ...written.bindings, ...managedAudio.bindings,...originalBindings);
    let saved;
    try {
      const week=weeklyPracticeStatement(db,job,token,now);
      await checkObjects();
      saved = week ? (await db.batch([week.guard,insert,week.cleanup]) as {meta:{changes?:number}}[])[1] : await insert.run();
    } catch (error) {
      const replay = await rereadGoalAudioCommit();
      if (replay) return replay;
      if(String(error).includes('CHECK'))await assertWeeklyPracticeCurrent(db,job,now);
      throw error;
    }
    if (!saved.meta.changes) {
      const existing = await db.prepare('SELECT result_hash FROM prepared_daily_plans WHERE job_id=?').bind(id).first<{result_hash:string}>();
      if (existing) {
        if (existing.result_hash !== hash) throw new ApiError(409, 'Job đã được soạn với kết quả khác.');
        return { status: 200, outcome: { prepared: true }, replayed: true };
      }
      const finished = await readJob(db, id);
      if (finished?.result_hash && finished.outcome && ['succeeded','failed','cancelled'].includes(finished.status)) {
        if (finished.result_hash !== hash) throw new ApiError(409, 'Job đã hoàn tất với kết quả khác.');
        return { status: 200, outcome: JSON.parse(finished.outcome), replayed: true };
      }
      await assertJobKnowledgeScope(db,job);
      const lost = await lostGoalAudio();
      if (lost) return lost;
      await assertManagedWrittenCurrent(db,job,context,options.managedEngineIssuance);
      await assertDailyContext(db, job);
      throw new ApiError(409, 'Lease hoặc dữ liệu vừa thay đổi; đọc lại job.');
    }
    return { status: 200, outcome: { prepared: true }, replayed: false };
  }
  const guards = [];
  if (planContext?.managedEngineExtra) {
    const extra = managedExtraGuard(job,planContext,options.managedExtraIssuance);
    guards.push(db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?,(${extra.sql}) FROM ai_jobs WHERE id=? AND apply_token=?`)
      .bind(token+':managed-extra', ...extra.bindings, id, token));
  }
  if ('attemptGuards' in prepared)
    for (const attempt of prepared.attemptGuards)
      guards.push(
        db
          .prepare(
            `INSERT INTO ai_apply_guards(token,valid) SELECT ?,CASE WHEN EXISTS(SELECT 1 FROM attempts a WHERE id=? AND learner_id=? AND status='pending' AND current_grade_id IS NULL
              ${'latestOnly' in prepared && prepared.latestOnly ? 'AND (' + latestPendingAttemptSql('a') + ')' : ''}) THEN 1 ELSE 0 END WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`,
          )
          .bind(token + ':' + attempt, attempt, job.learner_id, id, token),
      );
  if ('lessonGuard' in prepared && prepared.lessonGuard)
    guards.push(
      db
        .prepare(
          `INSERT INTO ai_apply_guards(token,valid) SELECT ?,CASE WHEN EXISTS(SELECT 1 FROM learning_lessons WHERE id=? AND user_id=? AND payload=?) THEN 1 ELSE 0 END WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`,
        )
        .bind(token + ':lesson', prepared.lessonGuard.id, job.learner_id, prepared.lessonGuard.payload, id, token),
    );
  if ('stateGuards' in prepared)
    for (const g of prepared.stateGuards)
      guards.push(
        db
          .prepare(
            `INSERT INTO ai_apply_guards(token,valid) SELECT ?,CASE WHEN coalesce((SELECT revision FROM skill_states WHERE skill_id=? AND learner_id=?),-1)=? THEN 1 ELSE 0 END WHERE EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)`,
          )
          .bind(token + ':' + g.skillId, g.skillId, job.learner_id, g.revision, id, token),
      );
  if ('guards' in prepared) guards.push(...prepared.guards);
  const isDaily = job.kind === 'plan' && job.purpose === 'daily';
  const dailyContext = isDaily ? JSON.parse(job.context_snapshot!) as PlanContext : null;
  // An ordinary scheduled Goal slot that the server marked eligible cannot
  // count an author's empty response as a completed daily delivery. Keep the
  // terminal receipt/reservation and fail once, rather than asking AI again.
  // Reviewed revisit lanes have their own consent/availability exception.
  const eligibleGoalNoDelivery = !!dailyContext && goalAssignment && job.trigger==='scheduled' &&
    !dailyContext.errorRevisitTarget && 'outcomes' in prepared && prepared.outcomes.some(o =>
      o.status==='no_action' && dailyContext.subjects.some(s=>s.subjectId===o.subjectId && s.slot.eligibleForPrimary===true));
  const validNoop = !eligibleGoalNoDelivery && !!dailyContext && 'outcomes' in prepared && prepared.outcomes.length > 0 && prepared.outcomes.every(o =>
    o.status === 'no_action' && (goalAssignment || dailyContext.adaptive?.mode === 'none' || dailyContext.subjects.some(s => s.subjectId === o.subjectId && !s.slot.eligibleForPrimary)));
  const guardDailyClaim = checkDailyContext || validNoop;
  const recoveryClaim = recoveringGoalTimeout
    ? `WITH recovery_context AS MATERIALIZED (SELECT id FROM ai_jobs WHERE id=? AND (${dailyGuard.sql})),
      recovery_sources AS MATERIALIZED (SELECT id FROM ai_jobs WHERE id=? AND (${planSourcesAllowedSql})) `
    : '';
  const claim = internalPreparedJob
    ? db.prepare(`UPDATE ai_jobs SET apply_token=? WHERE id=? AND status='leased' AND expires_at>? AND apply_token IS NULL
        AND EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id AND result_hash=?) AND ${planSourcesAllowedSql} AND ${dailyGuard.sql} AND ${listenGuard.sql}
        AND (${written.sql}) AND (${managedAudio.sql}) AND (${extendedGuard})`)
      .bind(token, id, now.toISOString(), hash, ...dailyGuard.bindings, ...listenGuard.bindings, ...written.bindings, ...managedAudio.bindings,...originalBindings)
    : db.prepare(`${recoveryClaim}UPDATE ai_jobs SET apply_token=? WHERE id=? AND status='leased' AND lease_token_sha256=? AND lease_expires_at>? AND expires_at>? AND apply_token IS NULL
        AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)
        AND ${recoveryClaim ? 'id IN (SELECT id FROM recovery_sources)' : job.kind==='plan' ? planSourcesAllowedSql : jobKnowledgeAllowedSql}
        ${recoveryClaim ? 'AND ?=1 AND id IN (SELECT id FROM recovery_context)' : guardDailyClaim ? 'AND ' + dailyGuard.sql : ''}
        AND ${listenGuard.sql} AND ${profileGuard.sql} AND (${written.sql}) AND (${managedAudio.sql}) AND (${extendedGuard})`)
      .bind(...(recoveryClaim ? [id,...dailyGuard.bindings,id] : []),token,id,job.lease_token_sha256,now.toISOString(),now.toISOString(),
        ...(recoveryClaim ? [Number(options.goalTimeoutAuthorized?.()===true)] : guardDailyClaim ? dailyGuard.bindings : []),
        ...listenGuard.bindings,...profileGuard.bindings,...written.bindings,...managedAudio.bindings,...originalBindings);
  let outcomeSql: string, outcomeParams: unknown[];
  const languageOutcome = 'languageOutcome' in prepared ? prepared.languageOutcome : null;
  const hasLanguageAssignments = languageOutcome?.lanes.some(lane=>lane.status==='saved') ?? false;
  if (languageOutcome) {
    outcomeSql = 'json(?)';
    outcomeParams = [JSON.stringify({
      languagePlan: languageOutcome,
      subjects: [{subjectId:languageOutcome.subjectId,status:hasLanguageAssignments ? 'applied' : 'no_action',
        lessonIds:languageOutcome.lanes.flatMap(lane=>lane.readerLessonId ? [lane.readerLessonId] : []),reason:languageOutcome.reason}],
      extraLessonIds:[],
    })];
  } else if ('outcomes' in prepared) {
    const fragments = prepared.outcomes.map(
      () =>
        `json_object('subjectId',?,'status',CASE WHEN ? IN ('stale','rejected','unchanged') THEN ? WHEN EXISTS(SELECT 1 FROM subjects WHERE id=? AND learner_id=? AND updated_at=? AND revision=?) AND (?='no_action' OR EXISTS(SELECT 1 FROM learning_lessons WHERE origin_job_id=? AND subject_id=?)) THEN ? ELSE 'stale' END,'lessonIds',json(coalesce((SELECT json_group_array(id) FROM learning_lessons WHERE origin_job_id=? AND subject_id=?),'[]')),'reason',?)`,
    );
    outcomeSql = "json_object('subjects',json('[' || " + (fragments.length ? fragments.join(" || ',' || ") : "''") + " || ']'),'extraLessonIds',json(coalesce((SELECT json_group_array(id) FROM learning_lessons WHERE origin_job_id=? AND slot='extra'),'[]')))";
    outcomeParams = prepared.outcomes.flatMap((o) => [
      o.subjectId,
      o.status,
      o.status,
      o.subjectId,
      job.learner_id,
      now.toISOString(),
      (parsed.data as typeof planResult._output).subjects.find((s) => s.subjectId === o.subjectId)!.expectedRevision + 1,
      o.status,
      id,
      o.subjectId,
      o.status,
      id,
      o.subjectId,
      o.reason,
    ]);
    outcomeParams.push(id);
  } else {
    outcomeSql =
      "json_object('gradeIds',json(coalesce((SELECT json_group_array(id) FROM grades WHERE job_id=?),'[]')),'clipped',json(?),'summary',?)";
    outcomeParams = [id, JSON.stringify('clipped' in prepared ? prepared.clipped : []),
      'omitStaleSummary' in prepared && prepared.omitStaleSummary ? '' : parsed.data.summary];
  }
  const usage = parsed.data.usage;
  const savedDailyLesson = `EXISTS(SELECT 1 FROM learning_lessons l WHERE l.origin_job_id=ai_jobs.id AND l.user_id=ai_jobs.learner_id AND l.assigned_date=ai_jobs.learning_day AND l.subject_id IN (SELECT json_extract(value,'$.subjectId') FROM json_each(ai_jobs.context_snapshot,'$.subjects')) AND (l.slot='primary' OR (l.slot='review' AND EXISTS(SELECT 1 FROM subjects s WHERE s.id=l.subject_id AND s.legacy_track IS NOT NULL) AND EXISTS(SELECT 1 FROM json_each(ai_jobs.context_snapshot,'$.subjects') c WHERE json_extract(c.value,'$.subjectId')=l.subject_id AND json_extract(c.value,'$.slot.eligibleForPrimary')=0))))`;
  // A no-op is valid only if every subject update actually won its revision check in this batch.
  const committedNoop = validNoop ? `NOT EXISTS(SELECT 1 FROM json_each(ai_jobs.context_snapshot,'$.subjects') c WHERE NOT EXISTS(SELECT 1 FROM subjects s WHERE s.id=json_extract(c.value,'$.subjectId') AND s.learner_id=ai_jobs.learner_id AND s.revision=json_extract(c.value,'$.revision')+1 AND s.updated_at=?))` : '0';
  const savedOpening = `EXISTS(SELECT 1 FROM learning_lessons l JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
    WHERE l.origin_job_id=ai_jobs.id AND l.user_id=ai_jobs.learner_id AND l.subject_id=ai_jobs.subject_id
      AND l.slot='primary' AND l.kind='diagnostic' AND s.status='active' AND s.learning_purpose IS NOT NULL)`;
  const classifiedOpening = isClassifiedOpening(job);
  const goalDelivery = `SELECT a.lesson_id,a.metadata,a.metadata_hash FROM goal_assignments a
    JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id AND l.origin_job_id=a.job_id
    JOIN subjects s ON s.id=l.subject_id AND s.learner_id=l.user_id
    WHERE a.job_id=ai_jobs.id AND a.learner_id=ai_jobs.learner_id AND a.subject_id=ai_jobs.subject_id
      AND l.assigned_date=ai_jobs.learning_day AND s.status='active'`;
  if (goalAssignment) outcomeSql = `json_set(${outcomeSql},'$.goalAssignment',json_object('protocol',1,'delivery',
    json((SELECT json_object('lessonId',lesson_id,'metadataHash',metadata_hash,'audioRefs',json((
        SELECT json_group_array(json_array(item_id,audio_hash_f,audio_hash_m)) FROM (
          SELECT item_id,audio_hash_f,audio_hash_m FROM lesson_items
          WHERE lesson_id=delivered.lesson_id AND stimulus='audio' ORDER BY rowid))),
      'itemIds',json((SELECT json_group_array(json_extract(item.value,'$.id'))
        FROM json_each(metadata,'$.steps') step,json_each(step.value,'$.items') item))) FROM (${goalDelivery}) delivered))) )`;
  if(eligibleGoalNoDelivery) outcomeSql=`json_set(${outcomeSql},'$.goalDailyNonDelivery','eligible_primary_missing')`;
  // Plan versus actual: what the planner asked for, and the Speak exercise that was really saved (or null).
  const goalSpeaking = prepared && 'speaking' in prepared ? prepared.speaking : undefined;
  if (goalAssignment && goalSpeaking) {
    outcomeSql = `json_set(${outcomeSql},'$.goalAssignment.speaking',json_object('planned',?,'assignmentId',
      (SELECT a.id FROM language_assignments a WHERE a.job_id=ai_jobs.id AND a.skill='speak' AND a.learner_id=ai_jobs.learner_id
        AND a.subject_id=ai_jobs.subject_id AND a.learning_day=ai_jobs.learning_day),
      'mode',(SELECT coalesce(json_extract(a.scenario,'$.mode'),'roleplay') FROM language_assignments a WHERE a.job_id=ai_jobs.id AND a.skill='speak')))`;
    outcomeParams.push(goalSpeaking.planned);
  }
  if (planContext?.errorRevisitTarget) {
    const family = planContext.errorRevisitTarget.reviewedCase;
    const transferPilot = isTransferPilot(family);
    outcomeSql = `json_set(${outcomeSql},'$.errorRevisit',json(coalesce(
      (SELECT json_object('status','saved','patternId',pattern_id,'lessonId',lesson_id,'itemId',item_id${transferPilot
        ? ",'transferFamily',?,'witnessVersion',?,'promptHash',prompt_hash,'skillId',skill_id" : ''})
       FROM lesson_error_revisits WHERE job_id=ai_jobs.id AND learner_id=ai_jobs.learner_id AND subject_id=ai_jobs.subject_id),
      json_object('status','skipped','reason',?))))`;
    if (family === 'domain') {
      outcomeSql = `json_set(${outcomeSql},'$.errorRevisit.retentionPolicy','revisit_item')`;
    }
    if (transferPilot) outcomeParams.push(family, transferWitnessVersion);
    outcomeParams.push(revisitWrites ? 'not_delivered' : revisitReason);
    if (transferPilot) {
      outcomeSql = `json_set(${outcomeSql},'$.errorRevisit.evidencePolicy','transfer_item')`;
    }
  }
  const guidedIntroSaved = `EXISTS(SELECT 1 FROM learning_lessons l
    WHERE l.origin_job_id=ai_jobs.id AND l.user_id=ai_jobs.learner_id AND l.subject_id=ai_jobs.subject_id
      AND l.slot='extra' AND l.step_role='intro'
      AND l.roadmap_step_id=json_extract(ai_jobs.context_snapshot,'$.adaptive.step.id'))`;
  const finalStatus = profileGuard.sql !== '1' ? `CASE WHEN ${guidedIntroSaved} THEN 'succeeded' ELSE 'failed' END` : languageOutcome ? (hasLanguageAssignments ? "'succeeded'" : "'cancelled'") : isDaily ? `CASE WHEN ${goalAssignment ? `EXISTS(${goalDelivery})` : savedDailyLesson} THEN 'succeeded' WHEN ${committedNoop} THEN 'cancelled' ELSE 'failed' END`
    : goalAssignment && job.purpose==='initial' ? `CASE WHEN EXISTS(${goalDelivery}) THEN 'succeeded' ELSE 'failed' END`
    : classifiedOpening ? `CASE WHEN ${savedOpening} THEN 'succeeded' ELSE 'failed' END` : "'succeeded'";
  const finalError = profileGuard.sql !== '1' ? `CASE WHEN ${guidedIntroSaved} THEN NULL ELSE 'Chưa lưu được bài Học mới.' END` : languageOutcome ? 'NULL' : isDaily ? `CASE WHEN ${savedDailyLesson} OR ${committedNoop} THEN NULL ELSE ${eligibleGoalNoDelivery?"'Sổ đủ điều kiện nhưng chưa giao bài mới.'":"'Không lưu được bài theo lịch.'"} END`
    : goalAssignment && job.purpose==='initial' ? `CASE WHEN EXISTS(${goalDelivery}) THEN NULL ELSE 'Chưa lưu được bài đầu tiên.' END`
    : classifiedOpening ? `CASE WHEN ${savedOpening} THEN NULL ELSE 'Chưa lưu được bài đầu tiên.' END` : 'NULL';
  const finish = (params: unknown[]) => db
    .prepare(
      `UPDATE ai_jobs SET status=${finalStatus},error=${finalError},result_hash=?,outcome=${outcomeSql},usage=?,cost_usd=?,updated_at=?,finished_at=? WHERE id=? AND apply_token=?`,
    )
    .bind(...(validNoop ? [now.toISOString(),now.toISOString()] : []), hash, ...params, JSON.stringify(usage), estimateCost(usage, priceTable, job.openai_calls ?? 0), now.toISOString(), now.toISOString(), id, token);
  // A guard violation also rolls back the claim and all lesson writes if
  // an in-batch trigger changes custody after the claim.
  const finalOriginalCheck = extendedListening ? [db.prepare(`INSERT INTO ai_apply_guards(token,valid)
    SELECT ?,${originalsCurrentSql} FROM ai_jobs WHERE id=? AND apply_token=?`)
    .bind(token+':originals',expected,id,token)] : [];
  const cleanup = db.prepare('DELETE FROM ai_apply_guards WHERE token LIKE ?').bind(token + ':%');
  let claimed = false;
  try {
    // Gap descriptions can also carry prose from the reviewed cases.
    const gaps = await jobGapStatements(db, job, planContext?.errorRevisitTarget || profileGuard.sql !== '1' ? [] : parsed.data.knowledgeGaps ?? [], token);
    const week=weeklyPracticeStatement(db,job,token,now,token);
    if (internalPreparedJob && extendedListening) {
      if (!await originalsPresent(audioBucket,originals)) return missingPreparedAudio();
    } else await checkObjects();
    const results = await db.batch([claim, ...(week ? [week.guard] : []), ...guards, ...(revisitWrites ? [revisitWrites.guard] : []), ...prepared.statements, ...(revisitWrites ? [revisitWrites.receipt, revisitWrites.verify] : []), ...gaps, finish(outcomeParams), ...finalOriginalCheck, ...(internalPreparedJob ? [db.prepare('DELETE FROM prepared_daily_plans WHERE job_id=? AND EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)').bind(id,id,token)] : []), cleanup]) as {meta:{changes?:number}}[];
    claimed = !!results[0]?.meta.changes;
  } catch (error) {
    const replay = await rereadGoalAudioCommit();
    if (replay) return replay;
    if (!String(error).includes('CHECK') && !String(error).includes('UNIQUE')) throw error;
    if(String(error).includes('CHECK'))await assertWeeklyPracticeCurrent(db,job,now);
    // The failed D1 batch rolled back, including the claim. Retry the original
    // prepared input once through the same lease and daily guards.
    if (revisitWrites) return applyResult(db,client,id,leaseToken,input,dryRun,now,priceTable,audioBucket,ttsSubjectIds,
      {...options,skipErrorRevisit:true});
    if (job.language_plan === 1 && 'languagePlan' in parsed.data &&
      parsed.data.languagePlan?.assignments.some(entry => entry.type === 'reader' && !!entry.recallItemId)) {
      const target = (JSON.parse(job.context_snapshot!) as PlanContext).languagePlan?.recallTarget;
      if (target && job.subject_id && (await dueLanguageRecall(db, job.learner_id, job.subject_id, job.learning_day, [target.lane]))?.skillId !== target.skillId)
        throw new DailyContextChanged();
    }
    const fallback = 'lateSupersession' in prepared ? prepared.lateSupersession : null;
    const current = (fallback && String(error).includes('CHECK'))
      ? await db.prepare(`SELECT count(*) AS pending FROM attempts a
          WHERE a.id IN (SELECT value FROM json_each(?)) AND a.learner_id=? AND a.submission_id=?
            AND (${latestPendingAttemptSql('a')})`)
        .bind(JSON.stringify(fallback.attemptIds), job.learner_id, job.ref_id).first<{pending:number}>()
      : null;
    if (!fallback || !current || current.pending === fallback.attemptIds.length)
      throw new ApiError(409, 'Dữ liệu vừa thay đổi; đọc lại job trước khi gửi lại.');
    // Each legacy grade checks its own attempt in this transaction. Drop the
    // stale cross-attempt proposals and recover skills from the grades that land.
    const results = await db.batch([claim, ...fallback.writes, finish([id, '[]', '']), cleanup]) as {meta:{changes?:number}}[];
    claimed = !!results[0]?.meta.changes;
  }
  const saved = await readJob(db, id);
  if (!claimed && saved?.prepared_result_hash) {
    if (saved.prepared_result_hash !== hash) throw new ApiError(409, 'Job đã được soạn với kết quả khác.');
    if (internalPreparedJob) {
      if (extendedListening &&
          !await db.prepare(`SELECT 1 WHERE ${originalsCurrentSql}`).bind(expected).first()) return missingPreparedAudio();
      await assertJobKnowledgeScope(db,job);
      await assertManagedWrittenCurrent(db,job,context,options.managedEngineIssuance);
      const lost = await lostGoalAudio();
      if (lost) return lost;
      await assertDailyContext(db, job);
      if (planContext?.managedEngineListening &&
          !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND (${managedAudio.sql})`).bind(id,...managedAudio.bindings).first())
        throw new DailyContextChanged();
      throw new ApiError(409, 'Lượt soạn đang được xử lý; đọc lại job.');
    }
    return { status: 200, outcome: { prepared: true }, replayed: true };
  }
  if (!(saved && ['succeeded','failed','cancelled'].includes(saved.status) && saved.outcome) || saved.result_hash !== hash) {
    await assertJobKnowledgeScope(db,job);
    if (saved?.status === 'leased' || saved?.status === 'prepared') {
      await assertManagedWrittenCurrent(db,job,context,options.managedEngineIssuance);
      const lost = await lostGoalAudio();
      if (lost) return lost;
      if (checkDailyContext) await assertDailyContext(db, job);
    }
    throw new ApiError(409, 'Lease hoặc dữ liệu vừa thay đổi; đọc lại job trước khi thử.');
  }
  if (!claimed) return { status: 200, outcome: JSON.parse(saved.outcome!), replayed: true };
  // A recheck changes which grade counts; skills follow the committed result.
  if (job.purpose === 'recheck' && 'skillIds' in prepared)
    for (const skillId of prepared.skillIds)
      await recomputeSkill(db, job.learner_id, skillId, now,(JSON.parse(job.context_snapshot!) as AssessContext).lesson.lessonId).catch((error) =>
        console.error('Skill not recomputed after recheck:', error instanceof Error ? error.message : error),
      );
  if(!skippedRoadmap&&job.kind==='plan'&&job.subject_id&&'subjects' in parsed.data&&parsed.data.subjects.some(s=>s.roadmapChanges?.length||s.openingSteps?.length))
    await checkCoverage(db,job.learner_id,job.subject_id).catch(()=>console.error('Roadmap coverage not refreshed.'));
  return { status: 200, outcome: JSON.parse(saved.outcome!), replayed: false };
}

/** Apply stored plans once on their learning day; no runner or model call is involved. */
// Invalidation only. Never use this predicate to authorize a lesson or audio write.
const revokedPreparedSql = `(${heldListeningAuthoringSql}) AND ai_jobs.openai_calls=1
  AND EXISTS(SELECT 1 FROM subjects s JOIN ai_subject_controls c ON c.subject_id=s.id
    WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.sensitivity='normal'
      AND c.tts_enabled=0 AND ${preparedSpeechBookSql})`;

export async function applyPreparedDaily(db: EvidenceDb, now: Date, priceTable?: string, audioBucket?: AudioReadBucket, ttsSubjectIds: readonly string[] = [], speaking: RevisitBindings = {}, options: { textRecoveryReady?: boolean; goalListen?: GoalListenBindings; managedEngineIssuance?: string; managedListeningIssuance?: string } = {}) {
  const day = berlinDay(now), stamp = now.toISOString();
  let failed=0;
  const available = measuredListeningAuthoring ? '1' : `NOT (${heldListeningAuthoringSql})`;
  await db.batch([
    db.prepare(`UPDATE ai_jobs SET status='expired',error='Bản soạn quá hạn',finished_at=?,updated_at=?,
      outcome=CASE WHEN assignment_protocol=1 THEN json_object('reason','prepared_expired','goalAssignment',json_object('protocol',1)) ELSE outcome END
      WHERE id IN (SELECT p.job_id FROM prepared_daily_plans p JOIN ai_jobs j ON j.id=p.job_id WHERE (j.learning_day<? OR j.expires_at<=?) AND ${available})
        AND status='leased' AND apply_token IS NULL`).bind(stamp,stamp,day,stamp),
    db.prepare("DELETE FROM prepared_daily_plans WHERE job_id IN (SELECT id FROM ai_jobs WHERE status='expired')"),
  ]);
  const {results=[]} = await db.prepare("SELECT j.*,p.result,p.result_hash AS prepared_hash FROM ai_jobs j JOIN prepared_daily_plans p ON p.job_id=j.id WHERE j.learning_day=? AND j.status='leased' ORDER BY j.id").bind(day).all<Job & {result:string;prepared_hash:string}>();
  for (const job of results) {
    if (holdsListeningLease(job)) {
      console.info(JSON.stringify({component:'prepared-daily',jobId:job.id,event:'listening_authoring_held'}));
      continue;
    }
    try {
      // Internal execution still uses the same validator, eligibility checks and atomic writer.
      const stored = JSON.parse(job.result);
      const payload = stored?.originalsFingerprint ? stored.input : stored;
      const applied = await applyResult(db, {} as AutomationClient, job.id, null, payload, false, now, priceTable, audioBucket, ttsSubjectIds, { internalPreparedJob: job, textRecoveryReady: options.textRecoveryReady, speaking, goalListen: options.goalListen, managedEngineIssuance: options.managedEngineIssuance, managedListeningIssuance: options.managedListeningIssuance })
        .catch(error => {
          // Only a definitive loss on a marked ordinary preparation can use
          // this handoff. Transport failures and uncertain writes stay retryable.
          if (!(error instanceof OriginalAudioMissing) || job.language_plan !== 0 || !isMeasuredListeningLease(job))
            throw error;
          return {status:422,errors:[{code:'original_audio_missing',path:'/subjects',message:error.message}]};
        });
      if (job.language_plan === 1 && applied.status === 422 && 'errors' in applied && applied.errors?.length &&
        applied.errors.every(issue=>issue.code==='language_audio_missing')) {
        await finishStalePreparedDaily(db,job,job.prepared_hash,now,'prepared_audio_missing');
        continue;
      }
      if (applied.status !== 422) continue;
      const revoked = applied.errors?.[0]?.code === 'prepared_tts_off';
      const ordinaryLong = job.language_plan === 0 && isMeasuredListeningLease(job);
      const daily = ordinaryLong ? dailyContextGuard(job,true) : {sql:'1',bindings:[]};
      const managed = ordinaryLong
        ? managedListeningGuard(job,JSON.parse(job.context_snapshot!),options.managedListeningIssuance)
        : {sql:'1',bindings:[]};
      await db.batch([
        db.prepare(`UPDATE ai_jobs SET status='failed',error='Bản soạn không còn hợp lệ',
          result_hash=?,outcome=CASE WHEN journey_version=1 THEN json_object('reason','prepared_invalid','languagePlanProtocol',1,'languageJourneyProtocol',1)
            WHEN language_plan=1 THEN json_object('reason','prepared_invalid','languagePlanProtocol',1)
            WHEN assignment_protocol=1 THEN json_object('reason','prepared_invalid','goalAssignment',json_object('protocol',1))
            ELSE ${revoked ? "json_object('reason','prepared_invalid','textOnly',1)" : "json_object('reason','prepared_invalid')"} END,finished_at=?,updated_at=?
          WHERE id=? AND status='leased' AND apply_token IS NULL
            AND EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=ai_jobs.id AND p.result_hash=?)
            AND (${ordinaryLong ? `(${revoked ? revokedPreparedSql : extendedListeningWriteSql}) AND (${planSourcesAllowedSql})` : '1'}) AND (${daily.sql}) AND (${managed.sql})`)
          .bind(job.prepared_hash,stamp,stamp,job.id,job.prepared_hash,...daily.bindings,...managed.bindings),
        db.prepare("DELETE FROM prepared_daily_plans WHERE job_id=? AND EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND status='failed' AND result_hash=prepared_daily_plans.result_hash)").bind(job.id,job.id),
      ]);
      failed++;
    } catch (error) {
      if (error instanceof DailyContextChanged || error instanceof JobKnowledgeChanged) {
        if (job.language_plan === 1) {
          await finishStalePreparedDaily(db,job,job.prepared_hash,now);
          continue;
        }
        await db.batch([
          db.prepare(`UPDATE ai_jobs SET status='failed',error=?,result_hash=(SELECT result_hash FROM prepared_daily_plans WHERE job_id=ai_jobs.id),
            outcome=CASE
            WHEN assignment_protocol=1 THEN json_object('reason','daily_context_changed','goalAssignment',json_object('protocol',1))
            WHEN (${ordinaryMeasuredParentSql('ai_jobs')}) AND EXISTS(
              SELECT 1 FROM subjects s WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id
                AND s.sensitivity='normal' AND ${preparedSpeechBookSql})
              THEN json_object('reason','daily_context_changed','textOnly',EXISTS(
                SELECT 1 FROM ai_subject_controls c WHERE c.subject_id=ai_jobs.subject_id AND c.tts_enabled=0))
            ELSE json_object('reason','daily_context_changed') END,finished_at=?,updated_at=?
            WHERE id=? AND status='leased' AND apply_token IS NULL
              AND EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id AND result_hash=?)`).bind(error.message, stamp, stamp, job.id, job.prepared_hash),
          db.prepare("DELETE FROM prepared_daily_plans WHERE job_id=? AND EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND status='failed' AND result_hash=prepared_daily_plans.result_hash)").bind(job.id, job.id),
        ]);
        continue;
      }
      console.error('Prepared daily plan could not be applied:', error instanceof Error ? error.message : error);
      failed++;
    }
  }
  return {failed};
}
