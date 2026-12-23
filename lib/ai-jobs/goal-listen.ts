import {freshGoalRecipe,verifyFreshGoalPair} from '../audio/goal-fresh-versions.ts';
import { scopedExtraRequestSql } from './managed-engine.ts';
import { dailyListeningAuthorityArgs, dailyListeningAuthoritySql, dailyListeningItemBound, dailyListeningPin, defaultDailyListeningScope, verifiedDailyListeningPin, type DailyListeningBindings } from './daily-listen-authority.ts';
import { activeFixedListeningSkillSql, fixedGoalListenFocusForNote, fixedGoalListenRequest, fixedListeningSkillArgs, fixedListeningSkillDigest, fixedListeningSkillGuardArgs, fixedListeningSkillPin, germanFixedListenFocus, germanListeningSeedPin, verifiedFixedListeningSkill, type FixedGoalListenBindings, type FixedGoalListenFocus } from './fixed-goal-listen.ts';
import { goalListenAllowlisted, goalListenCapability, goalListenIssuance, resolveGoalListenLocale, validateGoalListenPlacement } from '../audio/goal-listen-policy.ts';
import { goalListenManifestCovers, resolveGoalListenAssets, selectGoalListenAssets, type GoalListenAssetBindings, type VerifiedGoalListenAssets } from '../audio/goal-listen-assets.ts';
import type { LessonAudio } from '../audio/lesson.ts';
import type { LessonPackage } from '../contracts/lesson-package-v3.ts';
import { containsContactDetails, containsPossibleClinicalIdentifier } from '../automation/privacy.ts';
import { planContext, type PlanContext } from '../contracts/ai-common.ts';
import { goalAssignmentCapability, goalAssignmentMetadata, goalListenEntry, type GoalListenSnapshot, type VerifiedGoalListenGrant } from '../contracts/goal-assignment.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { notebookLanguageSql } from '../subjects/intent.ts';
import { promptHash } from '../lesson-v2/store.ts';
import { addDays } from '../learner-model/rules.ts';
import { openAiLeaseClientId } from './assessment-recovery.ts';
import { contextHash, type Job } from './context/common.ts';
import { supplementalGoalAudioSql } from './source-authority.ts';
import { seedGermanListeningForRequest, seedListeningCompetency, seededListeningCompetency, type ListeningSeedState } from '../subjects/listening-competency.ts';
import { goalWriterForBook, type GoalWriterBindings } from './goal-policy.ts';

export type GoalListenBindings = GoalListenAssetBindings & FixedGoalListenBindings & DailyListeningBindings & GoalWriterBindings & {
  OPENAI_ENABLED?: string;
  OPENAI_GOAL_LISTEN_FRESH?: string;
  LH_AUDIO_LESSON_KEYS?:string;
  OPENAI_API_KEY?: string;
};

type SubjectFacts = {
  status: string; sensitivity: string; revision: number; goal: string; tts: number;
  learner_status: string; role: string | null; has_guardian: number; name: string | null; display_name: string | null;
};

const subjectFactsSql = `FROM subjects s JOIN user u ON u.id=s.learner_id
  LEFT JOIN learner_settings ls ON ls.user_id=s.learner_id
  LEFT JOIN ai_subject_controls c ON c.subject_id=s.id`;
const noGuardianSql = 'NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)';
const extraPracticeTargetSql = `EXISTS(SELECT 1 FROM learner_requests r WHERE r.id=ai_jobs.ref_id
  AND r.job_id=ai_jobs.id AND r.learner_id=ai_jobs.learner_id AND r.subject_id=ai_jobs.subject_id
  AND r.kind='extra_practice' AND r.status IN ('queued','in_job'))`;

async function readGoalListenEligibility(db: EvidenceDb, job: Job, env?: GoalListenBindings) {
  if (!env?.OPENAI_GOAL_LISTEN_LEARNER_IDS || !env.OPENAI_GOAL_LISTEN_SUBJECT_IDS || !job.subject_id ||
      job.assignment_protocol !== 1 || job.language_plan === 1 || job.kind !== 'plan' || (job.purpose !== 'daily' && job.purpose !== 'request') ||
      !job.dedupe_key || job.dedupe_key.endsWith(':r1')) return null;
  const row = await db.prepare(`SELECT s.status,s.sensitivity,s.revision,s.goal,coalesce(c.tts_enabled,1) AS tts,
    u.status AS learner_status,u.name,ls.role,ls.display_name,NOT (${noGuardianSql}) AS has_guardian
    ${subjectFactsSql} JOIN ai_jobs j ON j.subject_id=s.id AND j.learner_id=s.learner_id
    WHERE j.id=? AND s.id=? AND s.learner_id=? AND s.system_kind IS NOT 'explore' AND ${supplementalGoalAudioSql('j','s')}
      AND (j.purpose<>'request' OR EXISTS(SELECT 1 FROM learner_requests r WHERE ${scopedExtraRequestSql('j')}))`)
    .bind(job.id, job.subject_id, job.learner_id).first<SubjectFacts>();
  if (!row) return null;
  const capability = await goalListenIssuance({
    capabilities: [goalAssignmentCapability, goalListenCapability],
    job: { kind: job.kind, assignmentProtocol: job.assignment_protocol, purpose: job.purpose,
      dedupeKey: job.dedupe_key, learnerId: job.learner_id, subjectId: job.subject_id },
    subject: { id: job.subject_id, learnerId: job.learner_id, status: row.status, sensitivity: row.sensitivity,
      ttsEnabled: row.tts === 1, revision: row.revision, goal: row.goal },
    learner: { id: job.learner_id, active: row.learner_status === 'active',
      settings: row.role === null ? null : { role: row.role }, hasGuardian: row.has_guardian !== 0 },
    openAiEnabled: env.OPENAI_ENABLED, hasOpenAiKey: !!env.OPENAI_API_KEY, hasUploadsBucket: !!env.UPLOADS,
    learnerAllowlist: env.OPENAI_GOAL_LISTEN_LEARNER_IDS, subjectAllowlist: env.OPENAI_GOAL_LISTEN_SUBJECT_IDS,
    bookPins: env.OPENAI_GOAL_LISTEN_BOOK_PINS, dailyPin:await verifiedDailyListeningPin(db,env,job),
  }, code => console.info(JSON.stringify({ component: 'goal-listen', code })));
  return capability ? { capability, row, subjectId: job.subject_id } : null;
}

/**
 * Before a queued daily Goal job is leased, seed the owner-authored listening competency for an
 * exactly authorized, supported book. Authorization stays in config; seeding adds only the skill.
 */
export async function seedDefaultGoalListening(db: EvidenceDb, job: Job, env: GoalListenBindings, now = new Date()):
  Promise<ListeningSeedState | 'not_authorized'> {
  if (job.status !== 'queued' || job.kind !== 'plan' || job.purpose !== 'daily' || job.assignment_protocol !== 1 ||
      job.language_plan === 1 || !job.subject_id || !job.dedupe_key || job.dedupe_key.endsWith(':r1') ||
      env.OPENAI_ENABLED !== 'true' || !env.OPENAI_API_KEY || !env.UPLOADS ||
      !defaultDailyListeningScope(env, job, '')) return 'not_authorized';
  const row = await db.prepare(`SELECT s.goal,${notebookLanguageSql('s')} AS locale FROM subjects s WHERE s.id=? AND s.learner_id=?`)
    .bind(job.subject_id, job.learner_id).first<{ goal: string; locale: string | null }>();
  const competency = seededListeningCompetency(row?.locale);
  if (!row || !defaultDailyListeningScope(env, job, row.goal)) return 'not_authorized';
  if (!competency || !row.locale || !goalListenManifestCovers(env, row.locale)) return 'unsupported';
  return seedListeningCompetency(db as Parameters<typeof seedListeningCompetency>[0], job, now);
}

export async function issueGoalListen(db: EvidenceDb, job: Job, env: GoalListenBindings): Promise<VerifiedGoalListenGrant | undefined> {
  const eligible = await readGoalListenEligibility(db, job, env);
  if (!eligible) return undefined;
  const { capability, subjectId } = eligible;
  const witness = await selectGoalListenAssets(db, env, capability.locale);
  if (!witness) return undefined;
  const listen: GoalListenSnapshot = {
    protocol: 1, locale: capability.locale, maxItems: 1, optional: true, voices: capability.voices, basis: capability.basis,
    bankVersion: 1, entryId: witness.pin.id, entryDigest: witness.pin.entrySha256,
    renderManifestVersion: witness.pin.manifestVersion, renderManifestSha256: witness.pin.manifestSha256,
    byteDigests: { f: witness.f.byteSha256, m: witness.m.byteSha256 },
  };
  return { jobId: job.id, learnerId: job.learner_id, subjectId, listen };
}

export async function seedFixedGermanListening(db: EvidenceDb, job: Job, env: GoalListenBindings,
  grant: VerifiedGoalListenGrant, now: Date) {
  const subjectId = job.subject_id;
  if (!subjectId || !job.ref_id || job.status !== 'queued' || job.purpose !== 'request' ||
      grant.jobId !== job.id || grant.learnerId !== job.learner_id || grant.subjectId !== subjectId ||
      grant.listen.entryId !== 'de-bakery-v1' ||
      !germanListeningSeedPin(env, job.learner_id, subjectId) ||
      !goalWriterForBook(env, job.learning_day, job.learner_id, subjectId)) return;
  const request = await db.prepare(`SELECT text,metadata FROM learner_requests
    WHERE id=? AND job_id=? AND subject_id=? AND learner_id=? AND status='in_job' AND kind='extra_practice'
      AND json_extract(metadata,'$.mode')='personal' AND json_extract(metadata,'$.focus')=?`)
    .bind(job.ref_id, job.id, subjectId, job.learner_id, germanFixedListenFocus).first<{ text: string; metadata: string }>();
  if (!request || fixedGoalListenFocusForNote(request.text) !== germanFixedListenFocus) return;
  await seedGermanListeningForRequest(db, { ...job, subject_id: subjectId }, grant.listen.basis.subjectRevision, request, now);
}

const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

function rawAudioItems(input: unknown) {
  const result = record(input);
  const items = (value: unknown, path: string, scope: Record<string, unknown> | undefined, slot: 'primary' | 'review' | 'extra') => list(record(value)?.items)
    .flatMap((raw, index) => {
      const item = record(raw);
      return item ? [{ item, path: path + '/items/' + index + '/audio', lessonPath: path, scope, slot }] : [];
    });
  const primary = list(result?.subjects).flatMap((subject, index) => [
    ...items(record(subject)?.primaryLesson, '/subjects/' + index + '/primaryLesson', record(subject), 'primary'),
    ...items(record(subject)?.reviewSet, '/subjects/' + index + '/reviewSet', record(subject), 'review'),
  ]);
  const extra = list(result?.explorations).flatMap((exploration, index) =>
    items(record(exploration)?.lesson, '/explorations/' + index + '/lesson', record(exploration), 'extra'));
  return [...primary, ...extra];
}

function privateAudioText(audio: unknown, row: SubjectFacts, context: PlanContext, learnerId: string) {
  const normalize = (text: string) => text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim();
  const names = [row.name, row.display_name, learnerId].flatMap(name => {
    const value = name && normalize(name);
    if (!value) return [];
    return [new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u')];
  });
  const subject = context.subjects[0];
  const personal = [row.goal, subject.title, subject.curriculum, subject.instructions, context.learner.personalPrompt,
    ...context.explorations.map(request => request.text)].filter((value): value is string => typeof value === 'string').map(normalize);
  return list(record(audio)?.lines).some(line => {
    const raw = record(line)?.text;
    if (typeof raw !== 'string') return true;
    const text = normalize(raw);
    if (containsContactDetails(raw) || containsPossibleClinicalIdentifier(raw, 'normal') ||
        names.some(name => name.test(text))) return true;
    for (let i = 0; i + 20 <= text.length; i++) {
      const fragment = text.slice(i, i + 20);
      if (personal.some(value => value.includes(fragment))) return true;
    }
    return false;
  });
}

export type GoalListenReference = Readonly<{ lessonPath: string; itemId: string; locale: GoalListenSnapshot['locale']; audio: LessonAudio; lessonId?:string }>;

export function goalListenLessonAudio(lesson: LessonPackage, reference?: GoalListenReference) {
  const assets = new Map<string, LessonAudio>();
  if (reference && lesson.contract === 'lesson-package/3' && lesson.items.some(item => item.id === reference.itemId && item.audio))
    assets.set(reference.itemId, reference.audio);
  return { lesson, assets };
}

type GoalListenAuthority = Readonly<{
  goal:string;
  goalHash:string;
  daily?:GoalListenSnapshot['basis']['daily'];
  revision:number;
  manifest:string|undefined;
  inheritedRequestTarget:boolean;
  fixed?:{focus:FixedGoalListenFocus;skill:NonNullable<Awaited<ReturnType<typeof verifiedFixedListeningSkill>>>};
  germanPromptHash?:string;
  path:string;
  locale:GoalListenSnapshot['locale'];
  requireFresh:boolean;
}>;
type GoalListenProof = GoalListenAuthority & Readonly<{
  reference:GoalListenReference;
  witness:Pick<VerifiedGoalListenAssets,'durationMs'> & {
    f:Pick<VerifiedGoalListenAssets['f'],'row'>;m:Pick<VerifiedGoalListenAssets['m'],'row'>;
  };
  fresh?:NonNullable<Awaited<ReturnType<typeof verifyFreshGoalPair>>>;
}>;
type FreshGoalPrepare=(recipe:NonNullable<Awaited<ReturnType<typeof freshGoalRecipe>>>,
  authority:ReturnType<typeof goalListenAuthorityGuard>)=>Promise<boolean>;

export const goalAudioMissing = (path: string) => ({
  path, code: 'goal_audio_missing', message: 'Ngữ liệu nghe đã duyệt không còn đủ hai bản âm thanh cho lượt này.',
});
const invalidAudio = (path: string) => ({
  path, code: 'goal_audio', message: 'Câu nghe và bước luyện cần khớp đúng ngữ liệu đã cấp cho lượt soạn.',
});

export async function readGoalListenProof(db: EvidenceDb, job: Job, input: unknown, env?: GoalListenBindings,prepareFresh?:FreshGoalPrepare) {
  const rawResult = record(input);
  if (rawResult?.contextHash !== job.context_hash) return {};
  const items = rawAudioItems(rawResult);
  const audio = items.filter(({ item }) => item.audio !== undefined);
  const rawMeta = record(record(rawResult?.goalAssignment)?.scenario);
  const placements = list(rawMeta?.steps).flatMap(step => list(record(step)?.items));
  const hasListen = placements.some(item => record(item)?.modality === 'listen');
  if (!audio.length && !hasListen) return {};
  const path = audio[0]?.path ?? '/goalAssignment/scenario/steps';
  if (audio.length !== 1 || !hasListen || audio[0].item.activity === 'recall')
    return { issue: invalidAudio(path) };

  const { item, slot, scope, lessonPath } = audio[0];
  const inheritedRequestTarget = slot === 'extra' && scope?.subjectId === null;
  const expectedSlot = job.purpose === 'daily' && slot === 'primary' && scope?.subjectId === job.subject_id ||
    job.purpose === 'request' && slot === 'extra' && !!job.ref_id && scope?.requestId === job.ref_id &&
    (scope.subjectId === job.subject_id || inheritedRequestTarget);
  if (!expectedSlot || scope?.action !== 'assign') return { issue: invalidAudio(path) };

  const snapshot = JSON.parse(job.context_snapshot ?? 'null') as unknown;
  const rawListen = record(record(snapshot)?.goalAssignment)?.listen;
  if (rawListen === undefined) return { issue: invalidAudio(path) };
  const parsed = planContext.safeParse(snapshot);
  const context = parsed.data;
  const listen = context?.goalAssignment?.listen;
  if (!context || !listen || context.tts || context.languagePlan || context.jobId !== job.id ||
      context.contextHash !== job.context_hash || context.purpose !== job.purpose || context.learningDay !== job.learning_day ||
      context.subjects.length !== 1 || context.subjects[0].sourceScope === 'notebook' || context.subjects[0].subjectId !== job.subject_id ||
      context.subjects[0].revision !== listen.basis.subjectRevision ||
      (job.purpose === 'request' && !context.explorations.some(request => request.requestId === job.ref_id)) ||
      context.goalAssignment?.listeningLanguages.length !== 1 || context.goalAssignment.listeningLanguages[0] !== listen.locale ||
      job.lease_client_id !== openAiLeaseClientId || !env ||
      await contextHash({ ...context, contextHash: undefined }) !== job.context_hash)
    return { issue: goalAudioMissing(path) };

  if (inheritedRequestTarget) {
    const request = context.explorations.find(entry => entry.requestId === job.ref_id);
    if (request?.kind !== 'extra_practice' || request.subjectId !== job.subject_id ||
        !await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ref_id=? AND subject_id=? AND learner_id=? AND ${extraPracticeTargetSql}`)
          .bind(job.id, job.ref_id, job.subject_id, job.learner_id).first())
      return { issue: invalidAudio(path) };
  }

  const fixed = fixedGoalListenRequest(context);
  const focus = fixed?.focus;
  const fixedSkill = focus ? await verifiedFixedListeningSkill(db, env, job.learner_id, context.subjects[0].subjectId, focus) : undefined;
  if (fixed && (!fixedSkill || fixedSkill.skillId !== fixed.fixedSkillId ||
      await fixedListeningSkillDigest(fixedSkill) !== fixed.fixedSkillDigest))
    return { issue: goalAudioMissing(path) };
  const german = focus === germanFixedListenFocus;
  if (german && (fixed?.requestId !== job.ref_id || inheritedRequestTarget || typeof item.prompt !== 'string'))
    return { issue: invalidAudio(path) };

  const eligible = await readGoalListenEligibility(db, job, env);
  const entry = goalListenEntry(listen);
  if (!eligible || !entry || eligible.capability.locale !== listen.locale ||
      eligible.capability.basis.subjectRevision !== listen.basis.subjectRevision ||
      eligible.capability.basis.goalHash !== listen.basis.goalHash ||
      JSON.stringify(eligible.capability.basis.daily) !== JSON.stringify(listen.basis.daily) ||
      eligible.capability.voices.f !== listen.voices.f || eligible.capability.voices.m !== listen.voices.m)
    return { issue: goalAudioMissing(path) };

  const metadata = goalAssignmentMetadata.safeParse(rawMeta);
  const placementItems = items.map(({ item }) => ({ id: typeof item.id === 'string' ? item.id : '', audio: item.audio }));
  const daily = listen.basis.daily;
  const placement = metadata.data?.steps.flatMap(step=>step.items).find(entry=>entry.modality==='listen' && entry.id===item.id);
  if (daily && !dailyListeningItemBound(daily,item,placement?.skill,scope?.skillChanges))
    return { issue: invalidAudio(path) };
  if (!metadata.success || typeof item.id !== 'string' ||
      !await validateGoalListenPlacement({ ...eligible.capability, catalog: [entry] }, placementItems, metadata.data) ||
      privateAudioText(item.audio, eligible.row, context, job.learner_id))
    return { issue: invalidAudio(path) };

  const manifest = env.GOAL_LISTEN_AUDIO_MANIFEST;
  const authority:GoalListenAuthority={
    goal:eligible.row.goal,goalHash:eligible.capability.basis.goalHash,daily:listen.basis.daily,revision:eligible.row.revision,
    manifest,inheritedRequestTarget,path,locale:listen.locale,requireFresh:context.goalFreshAudio===1,
    ...(fixedSkill&&focus?{fixed:{focus,skill:fixedSkill}}:{}),
    ...(german&&typeof item.prompt==='string'?{germanPromptHash:await promptHash(item.prompt)}:{}),
  };
  let witness: GoalListenProof['witness'];
  let fresh: GoalListenProof['fresh'];
  let lessonId:string|undefined;
  if(context.goalFreshAudio===1){
    // No legacy fall-back for a lease frozen as fresh. No provider calls occur
    // in the proof reader (or in the currently sealed producer).
    const recipe=env.OPENAI_GOAL_LISTEN_FRESH==='1'&&env.UPLOADS&&await freshGoalRecipe(job,listen,manifest);
    if(!recipe||!env.UPLOADS)return {issue:goalAudioMissing(path)};
    fresh=await verifyFreshGoalPair(db,env.UPLOADS,job,recipe)??undefined;
    if(!fresh&&prepareFresh&&await prepareFresh(recipe,goalListenAuthorityGuard(job,authority,env)))
      fresh=await verifyFreshGoalPair(db,env.UPLOADS,job,recipe)??undefined;
    if(!fresh)return {issue:goalAudioMissing(path)};
    lessonId=recipe.lessonId;
    const asset=(row:NonNullable<GoalListenProof['fresh']>['f'])=>({row:{...row,r2_key:row.object_key,lang:listen.locale}});
    witness={f:asset(fresh.f),m:asset(fresh.m),durationMs:Math.max(fresh.f.duration_ms,fresh.m.duration_ms)};
  } else {
    const legacy = await resolveGoalListenAssets(db, { GOAL_LISTEN_AUDIO_MANIFEST: manifest, UPLOADS: env.UPLOADS },
      { locale: listen.locale, audio: item.audio, pin: {
        id: entry.id, entrySha256: listen.entryDigest, manifestVersion: listen.renderManifestVersion,
        manifestSha256: listen.renderManifestSha256,
      } });
    if(!legacy||legacy.f.byteSha256!==listen.byteDigests.f||legacy.m.byteSha256!==listen.byteDigests.m)
      return {issue:goalAudioMissing(path)};
    witness=legacy;
  }

  const proof: GoalListenProof = {
    reference: { lessonPath, itemId: item.id, locale: listen.locale, ...(lessonId?{lessonId}:{}),audio: {
      hashF: witness.f.row.hash, hashM: witness.m.row.hash, durationMs: witness.durationMs,
    } },
    ...authority,witness,...(fresh?{fresh}:{}),
  };
  return { proof };
}

function goalListenAuthorityGuard(job:Job,proof:GoalListenAuthority,env?:GoalListenBindings) {
  const {fixed,germanPromptHash}=proof;
  const german = fixed?.focus === germanFixedListenFocus;
  const explicit=dailyListeningPin(env?.OPENAI_GOAL_LISTEN_DAILY_PINS,job,env?.OPENAI_GOAL_LISTEN_BOOK_PINS);
  // A default grant stays bound to its sealed basis; SQL below rechecks the epoch and exact row.
  const daily=explicit!==undefined || !proof.daily || !env || !job.subject_id ? explicit :
    defaultDailyListeningScope(env,job,proof.goal) && proof.daily.skillKey===seededListeningCompetency(proof.locale)?.key
      ? { learnerId:job.learner_id, subjectId:job.subject_id, locale:proof.locale, goalHash:proof.goalHash, basis:proof.daily }
      : undefined;
  const scopeCurrent=daily===undefined && !proof.daily ? resolveGoalListenLocale(env?.OPENAI_GOAL_LISTEN_BOOK_PINS, {
      learnerId:job.learner_id,subjectId:job.subject_id ?? '',goal:proof.goal,revision:proof.revision,goalHash:proof.goalHash,
    })===proof.locale : daily && daily.goalHash===proof.goalHash && daily.locale===proof.locale &&
      JSON.stringify(daily.basis)===JSON.stringify(proof.daily);
  const currentFixed = fixed && env && job.subject_id && fixedListeningSkillPin(env, job.learner_id, job.subject_id, fixed.focus);
  const sameFixed = !fixed || (fixed.skill.seeded
    ? env && job.subject_id && germanListeningSeedPin(env, job.learner_id, job.subject_id) &&
      goalWriterForBook(env, job.learning_day, job.learner_id, job.subject_id)
    : currentFixed && fixedListeningSkillArgs(currentFixed).every((value, index) => value === fixedListeningSkillArgs(fixed.skill)[index]));
  const configured = env?.OPENAI_ENABLED === 'true' && !!env.OPENAI_API_KEY && !!env.UPLOADS &&
    env.GOAL_LISTEN_AUDIO_MANIFEST === proof.manifest && (!proof.requireFresh||env.OPENAI_GOAL_LISTEN_FRESH==='1') && sameFixed &&
    goalListenAllowlisted(env.OPENAI_GOAL_LISTEN_LEARNER_IDS, job.learner_id) && !!job.subject_id &&
    goalListenAllowlisted(env.OPENAI_GOAL_LISTEN_SUBJECT_IDS, job.subject_id) && scopeCurrent;
  return {
    sql: `?=1 AND ai_jobs.assignment_protocol=1 AND ai_jobs.language_plan=0 AND ai_jobs.kind='plan' AND ai_jobs.purpose=? AND ai_jobs.learning_day=?
      AND ai_jobs.dedupe_key=? AND ai_jobs.learner_id=? AND ai_jobs.subject_id=? AND ai_jobs.ref_id IS ? AND ai_jobs.lease_client_id=?
      AND ai_jobs.context_hash=? AND ai_jobs.context_snapshot=?
      AND EXISTS(SELECT 1 ${subjectFactsSql} WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id
        AND s.revision=? AND s.goal=? AND s.status='active' AND s.system_kind IS NOT 'explore'
        AND s.sensitivity='normal' AND coalesce(c.tts_enabled,1)=1
        AND u.status='active' AND ls.role='adult' AND ${noGuardianSql} AND ${supplementalGoalAudioSql('ai_jobs','s')}
        ${german ? `AND ${notebookLanguageSql('s')}='de-DE'` : ''}
        ${fixed?.skill.seeded ? "AND coalesce(s.source_scope,'supplemental')='supplemental'" : ''}
        ${daily ? 'AND '+dailyListeningAuthoritySql('s') : ''})
      ${proof.inheritedRequestTarget || german ? 'AND ' + extraPracticeTargetSql : ''}
      ${fixed ? 'AND ' + activeFixedListeningSkillSql(fixed.skill) : ''}
      ${german ? `AND NOT EXISTS(SELECT 1 FROM lesson_items i
        WHERE i.learner_id=ai_jobs.learner_id AND i.subject_id=ai_jobs.subject_id AND i.prompt_hash=? AND i.created_at>=?)` : ''}`,
    bindings: [Number(Boolean(configured)), job.purpose, job.learning_day, job.dedupe_key, job.learner_id, job.subject_id, job.ref_id, openAiLeaseClientId,
      job.context_hash, job.context_snapshot, proof.revision, proof.goal, ...(daily ? dailyListeningAuthorityArgs(daily) : []),
      ...(fixed ? fixedListeningSkillGuardArgs(fixed.skill) : []), ...(german ? [germanPromptHash, addDays(job.learning_day, -89)] : [])],
  };
}

export function goalListenGuard(job:Job,proof?:GoalListenProof,env?:GoalListenBindings) {
  if(!proof)return {sql:'1=1',bindings:[]};
  const guard=goalListenAuthorityGuard(job,proof,env);
  const {witness}=proof;
  const asset = `EXISTS(SELECT 1 FROM audio_assets
    WHERE hash=? AND r2_key=? AND lang=? AND rate=? AND voices=? AND bytes=? AND duration_ms=?)`;
  const assetBindings = ({ row }: GoalListenProof['witness']['f']) =>
    [row.hash, row.r2_key, row.lang, row.rate, row.voices, row.bytes, row.duration_ms];
  const exactFresh = `EXISTS(SELECT 1 FROM scoped_audio_versions v JOIN audio_asset_digests d ON d.hash=v.hash
    WHERE v.hash=? AND v.lesson_id=? AND v.object_key=? AND v.object_version=? AND v.byte_sha256=?
      AND v.bytes=? AND v.voice_role=? AND v.origin_job_id=ai_jobs.id AND d.byte_sha256=v.byte_sha256)`;
  const versionArgs=(v:NonNullable<GoalListenProof['fresh']>['f'])=>
    [v.hash,v.lesson_id,v.object_key,v.object_version,v.byte_sha256,v.bytes,v.voice_role];

  return {
    sql:`${guard.sql} AND ${asset} AND ${asset} ${proof.fresh?'AND '+exactFresh+' AND '+exactFresh:''}`,
    bindings:[...guard.bindings,...assetBindings(witness.f),...assetBindings(witness.m),
      ...(proof.fresh?[...versionArgs(proof.fresh.f),...versionArgs(proof.fresh.m)]:[])],
  };
}

export async function goalListenGuardCurrent(db: EvidenceDb, job: Job, guard: ReturnType<typeof goalListenGuard>) {
  return !!await db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND ${guard.sql}`).bind(job.id, ...guard.bindings).first();
}
