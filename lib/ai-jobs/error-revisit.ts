import { errorRevisitVariant, type PlanContext, type PlanResult } from '../contracts/ai-common.ts';
import type { LessonPackageV3 } from '../contracts/lesson-package-v3.ts';
import { berlinDay } from '../daily-policy.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { sha256Hex } from '../hash.ts';
import { addDays, normalizeErrorLabel } from '../learner-model/rules.ts';
import { promptHash } from '../lesson-v2/store.ts';
import { safeText, type Job } from './context/common.ts';
import { canonicalRevisitLesson, compatibleRevisitCase, reviewedRevisitCase, reviewedRevisitScope, revisitPracticeOptions, type RevisitScope } from './error-revisit-cases.ts';
import { isTransferPilot, transferPilotCases, type TransferPilotId } from './transfer-pilot-cases.ts';
import { ApiError } from '../api-error.ts';
import { consentParams, liveTransferConsentSql, readTransferConsent, transferPilotPin, type TransferConsent, type TransferPilotBindings } from './transfer-consent.ts';
import { transferWitnessVersion, witnessFields } from './transfer-witness.ts';

type Target = NonNullable<PlanContext['errorRevisitTarget']>;
type Modality = Target['modality'];

const patternsSql = `
  SELECT p.id,p.skill_id,p.label,p.label_norm,p.category,p.last_seen_at,
         st.revision,st.review_kind,st.next_review_day,
         s.learning_purpose,s.target_language,s.framework,s.instructions,s.level,s.curriculum,s.sensitivity
  FROM error_patterns p
  JOIN subjects s ON s.id=p.subject_id AND s.learner_id=p.learner_id
  JOIN user u ON u.id=s.learner_id
  JOIN skills k ON k.id=p.skill_id AND k.learner_id=p.learner_id AND k.subject_id=p.subject_id
  LEFT JOIN skill_states st ON st.skill_id=k.id AND st.learner_id=k.learner_id AND st.subject_id=k.subject_id
  WHERE p.learner_id=? AND p.subject_id=? AND p.confidence='confirmed'
    AND p.status IN ('open','improving') AND p.category IN ('knowledge','application')
    AND k.status='active' AND s.status='active' AND u.status='active' AND s.system_kind IS NOT 'explore'
    AND coalesce((SELECT c.openai_enabled FROM ai_subject_controls c WHERE c.subject_id=s.id),1)=1
    AND (st.review_kind IS NOT 'remediation' OR st.next_review_day IS NULL OR st.next_review_day<=?)
    AND NOT EXISTS (
      SELECT 1 FROM lesson_error_revisits r
      JOIN learning_lessons l ON l.id=r.lesson_id AND l.user_id=r.learner_id AND l.subject_id=r.subject_id
      WHERE r.learner_id=p.learner_id AND r.subject_id=p.subject_id AND (
        r.learning_day=? OR (r.pattern_id=p.id AND (
          r.learning_day>? OR l.completed_at IS NULL OR EXISTS(
            SELECT 1 FROM attempts a WHERE a.lesson_id=r.lesson_id AND a.item_id=r.item_id
            AND a.learner_id=r.learner_id AND a.subject_id=r.subject_id AND a.attempt_no=1
            AND a.status IN ('pending','disputed')
          ) OR (
            l.completed_at IS NOT NULL AND EXISTS (
              SELECT 1 FROM attempts a JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
              LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=l.user_id
                AND j.subject_id=l.subject_id AND json_valid(j.outcome)
              WHERE a.lesson_id=r.lesson_id AND a.item_id=r.item_id AND a.learner_id=r.learner_id
                AND a.subject_id=r.subject_id AND a.status='graded' AND a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none'
                AND g.result='correct' AND g.superseded_by IS NULL AND a.created_at>=p.last_seen_at
                AND CASE WHEN json_extract(j.outcome,'$.errorRevisit.evidencePolicy')='transfer_item'
                  THEN json_extract(j.outcome,'$.errorRevisit.witnessVersion')='${transferWitnessVersion}' AND g.grader='auto'
                  ELSE 1 END
                AND ((?=1 AND a.day>?) OR st.next_review_day IS NULL OR st.next_review_day>?)
            )
          )
        ))
      )
    )`;

const evidenceSql = `
  SELECT a.id,a.day,g.id AS grade,g.result,g.score,g.errors,
    (length(trim(a.answer))>=8 AND instr(lower(?),lower(trim(a.answer)))>0) AS verbatim,
    CASE WHEN g.grader='auto' THEN coalesce((SELECT d.errors FROM attempt_diagnoses d
      WHERE d.attempt_id=a.id AND d.learner_id=a.learner_id ORDER BY d.created_at DESC,d.id DESC LIMIT 1),'[]')
      ELSE '[]' END AS diagnoses
  FROM attempts a
  JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id AND g.superseded_by IS NULL
  JOIN submissions sub ON sub.id=a.submission_id AND sub.lesson_id=a.lesson_id AND sub.learner_id=a.learner_id
  JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id
  JOIN lesson_items item ON item.lesson_id=l.id AND item.item_id=a.item_id
    AND item.learner_id=a.learner_id AND item.subject_id=a.subject_id
  LEFT JOIN ai_jobs j ON j.id=l.origin_job_id AND j.learner_id=a.learner_id AND j.subject_id=a.subject_id AND json_valid(j.outcome)
  LEFT JOIN goal_assignments ga ON ga.lesson_id=l.id AND ga.learner_id=l.user_id
    AND ga.subject_id=l.subject_id AND ga.job_id=l.origin_job_id
  WHERE a.learner_id=? AND a.subject_id=? AND a.day<=?
    AND a.status='graded' AND a.attempt_no=1 AND a.support='none' AND a.tutor_evidence='none' AND sub.status='graded'
    AND l.completed_at IS NOT NULL AND g.result IN ('partial','incorrect')
    AND item.flag IS NULL AND item.stage NOT IN ('guided','retrieval')
    AND a.context='lesson' AND a.stimulus='text' AND item.stimulus='text'
    AND json_extract(j.outcome,'$.errorRevisit.evidencePolicy') IS NOT 'transfer_item'
    AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.status IN ('open','rechecking','needs_human'))
    AND ? IN (SELECT value FROM json_each(a.skill_ids))
    AND ?=coalesce(l.language_skill,(
      SELECT json_extract(m.value,'$.modality')
      FROM json_each(ga.metadata,'$.steps') step, json_each(step.value,'$.items') m
      WHERE json_extract(m.value,'$.id')=a.item_id AND json_extract(m.value,'$.skill')=?
    ), CASE WHEN ga.lesson_id IS NULL THEN 'domain' END)`;

type Pattern = RevisitScope & {
  id: string; skill_id: string; label: string; label_norm: string; category: Target['category'];
  last_seen_at: string; revision: number | null;
};
type ErrorEvidence = {
  id: string; day: string; grade: string; result: string; score: number; errors: string; diagnoses: string; verbatim: number;
};

export function scheduledRevisit(job: Job) {
  return job.purpose === 'daily' && job.kind === 'plan' && job.trigger === 'scheduled' && !!job.subject_id;
}

export function supportsRevisitProtocol(job: Job, modality: Modality) {
  if (job.journey_version !== 0) return false;
  return modality === 'write'
    ? job.language_plan === 1 && job.assignment_protocol === 0
    : modality === 'domain' && job.language_plan === 0 && job.assignment_protocol === 1;
}

function patternParams(job: Job) {
  // A correct first attempt on a revisit can seed a later check on a different case.
  // Keep the normal review schedule and allow at least five distinct Berlin days between those attempts.
  return [job.learner_id, job.subject_id, job.learning_day, job.learning_day,
    addDays(job.learning_day, -3), Number(supportsRevisitProtocol(job, 'domain')), addDays(job.learning_day, -5), job.learning_day];
}

function evidenceParams(job: Job, pattern: Pattern, modality: Modality) {
  return [pattern.label, job.learner_id, job.subject_id, job.learning_day, pattern.skill_id, modality, pattern.skill_id];
}

async function proof(db: EvidenceDb, job: Job, pattern: Pattern, target: Target, consent?: TransferConsent) {
  const {modality, reviewedCase} = target;
  const {results = []} = await db.prepare(`${evidenceSql} ORDER BY a.day DESC,a.created_at DESC,a.id LIMIT 120`)
    .bind(...evidenceParams(job, pattern, modality)).all<ErrorEvidence>();
  if (results.some(row=>row.verbatim)) return null;
  const days = new Map<string, ErrorEvidence>();
  for (const row of results) {
    const errors = [...JSON.parse(row.errors), ...JSON.parse(row.diagnoses)];
    if (errors.some(error => !error.unverified && (!error.skillId || error.skillId === pattern.skill_id) &&
        error.category === pattern.category && typeof error.label === 'string' &&
        normalizeErrorLabel(error.label) === pattern.label_norm) && !days.has(row.day)) days.set(row.day, row);
    if (days.size === 2) break;
  }
  const rows = [...days.values()];
  if (rows.length !== 2 || rows[0].day >= job.learning_day || berlinDay(new Date(pattern.last_seen_at)) >= job.learning_day) return null;
  const {sensitivity, ...legacyFields} = pattern;
  if (isTransferPilot(reviewedCase) && (!consent || rows[0].day > addDays(job.learning_day, -5) ||
      berlinDay(new Date(pattern.last_seen_at)) > addDays(job.learning_day, -5))) return null;
  // Keep the fingerprint of already prepared German and MTB jobs stable.
  return {pattern, rows, hash: await sha256Hex(JSON.stringify([
    isTransferPilot(reviewedCase) ? {...legacyFields,sensitivity,consent} : legacyFields, rows,
  ]))};
}

async function pilotHasFreshMaterial(db: EvidenceDb, job: Job, id: TransferPilotId) {
  const family = transferPilotCases[id];
  const [practice, cases] = await Promise.all([
    Promise.all([...family.practice,...family.extraPractice].map(([prompt]) => promptHash(prompt))),
    Promise.all(family.cases.map(({prompt}) => promptHash(prompt))),
  ]);
  const used = await db.prepare(`SELECT
    count(DISTINCT CASE WHEN created_at>=? AND prompt_hash IN (SELECT value FROM json_each(?)) THEN prompt_hash END) AS practice,
    count(DISTINCT CASE WHEN prompt_hash IN (SELECT value FROM json_each(?)) THEN prompt_hash END) AS cases
    FROM lesson_items WHERE learner_id=? AND subject_id=? AND prompt_hash IN (SELECT value FROM json_each(?))`)
    .bind(addDays(job.learning_day,-89),JSON.stringify(practice),JSON.stringify(cases),
      job.learner_id,job.subject_id,JSON.stringify([...practice,...cases])).first<{practice:number;cases:number}>();
  return !!used && practice.length - used.practice >= family.maxRevisitItems && used.cases < cases.length;
}

export async function dueErrorRevisit(db: EvidenceDb, job: Job, subject: Pick<PlanContext['subjects'][number], 'subjectId'|'sensitivity'|'slot'>,
  modalities: readonly Modality[], targets: readonly string[], consent?: TransferConsent): Promise<Target | undefined> {
  const supported = modalities.filter(modality => supportsRevisitProtocol(job, modality));
  if (!scheduledRevisit(job) || job.subject_id !== subject.subjectId || !subject.slot.eligibleForPrimary || !supported.length) return;
  const {results = []} = await db.prepare(`${patternsSql}
    AND (json_array_length(?)=0 OR p.skill_id IN (SELECT value FROM json_each(?)))
    ORDER BY p.last_seen_at,p.days_seen DESC,p.id LIMIT 4`)
    .bind(...patternParams(job), JSON.stringify(targets), JSON.stringify(targets)).all<Pattern>();
  for (const pattern of results) {
    const label = safeText(pattern.label, subject.sensitivity);
    if (!label || label !== pattern.label || label.includes(job.learner_id)) continue;
    for (const modality of supported) {
      const reviewedCase = reviewedRevisitScope(pattern, modality);
      if (isTransferPilot(reviewedCase) && (!consent || consent.ownerId !== job.learner_id || consent.subjectId !== job.subject_id || targets.length > 1)) continue;
      const target = {subjectId:subject.subjectId,patternId:pattern.id,skillId:pattern.skill_id,
        category:pattern.category,label,modality,reviewedCase,evidenceHash:''};
      if (!reviewedRevisitCase(target)) continue;
      const current = await proof(db, job, pattern, target, consent);
      if (current && (!isTransferPilot(reviewedCase) || await pilotHasFreshMaterial(db,job,reviewedCase)))
        return {...target,evidenceHash:current.hash};
    }
  }
}

async function readRevisitProof(db: EvidenceDb, job: Job, target: Target, consent?: TransferConsent) {
  if (!scheduledRevisit(job) || job.subject_id !== target.subjectId || !supportsRevisitProtocol(job, target.modality)) return null;
  const pattern = await db.prepare(`${patternsSql} AND p.id=? AND p.skill_id=? AND p.category=?`)
    .bind(...patternParams(job), target.patternId,target.skillId,target.category).first<Pattern>();
  if (!pattern || pattern.label !== target.label || !target.reviewedCase ||
      target.reviewedCase !== reviewedRevisitScope(pattern, target.modality) ||
      !reviewedRevisitCase(target)) return null;
  const match = await proof(db,job,pattern,target,consent);
  return match?.hash === target.evidenceHash ? match : null;
}

/** Recheck before exporting a leased pilot context or reserving a provider call. */
export async function assertTransferRevisitCurrent(db: EvidenceDb, job: Job, env: TransferPilotBindings,
  target: PlanContext['errorRevisitTarget']) {
  if (!target || !isTransferPilot(target.reviewedCase)) return;
  const consent = await readTransferConsent(db,transferPilotPin(env,job.learner_id,job.subject_id));
  if (!consent || !await readRevisitProof(db,job,target,consent))
    throw new ApiError(409,'Lượt ôn tự làm đã thay đổi. Hãy tải lại.');
  return consent;
}

function compatible(result: PlanResult, context: PlanContext, target: Target) {
  if (result.explorations.length) return;
  if (context.languagePlan) {
    if (context.languagePlan.protocol !== 1 || context.languagePlan.recallTarget || target.modality !== 'write' ||
        result.languagePlan?.protocol !== 1 || result.languagePlan.assignments.length !== 1 ||
        result.subjects.some(subject => subject.primaryLesson || subject.reviewSet)) return;
    const [entry] = result.languagePlan.assignments;
    if (entry.type === 'reader' && entry.skill === 'write' && !entry.recallItemId) return entry.lesson;
    return;
  }
  const subject = result.subjects.find(entry => entry.subjectId === target.subjectId && entry.action === 'assign');
  const scenario = result.goalAssignment?.scenario;
  if (context.goalAssignment?.protocol !== 1 || target.modality !== 'domain' ||
      result.subjects.length !== 1 || !subject || subject.reviewSet || subject.primarySourceIds?.length ||
      subject.notebookSetup || subject.openingSteps || subject.roadmap?.length || subject.roadmapChanges?.length ||
      subject.skillChanges.length || subject.masteryProposals.length || subject.requestsHandled.length ||
      result.goalAssignment?.speaking || context.goalAssignment?.dueRecall || scenario?.recallItemId ||
      scenario?.sourceIds.length || scenario?.steps.some(step => step.items.some(item =>
        item.modality !== target.modality))) return;
  return subject.primaryLesson ?? undefined;
}

function canonicalInput(result: PlanResult, context: PlanContext, target: Target) {
  const family = reviewedRevisitCase(target);
  const lesson = compatible(result,context,target);
  const subject = context.subjects.find(subject => subject.subjectId === target.subjectId);
  if (!family || !lesson || lesson.template !== 'skill' || lesson.sources.length ||
      subject?.level.trim() !== family.level ||
      ('framework' in family && lesson.items.length > family.maxRevisitItems) ||
      (family.extraPractice && lesson.items.length > family.practice.length + family.extraPractice.length)) return;
  const skill = subject.skills.find(skill => skill.skillId === target.skillId);
  const matches = (ref: string) => ref === target.skillId || (!!skill && ref === 'key:' + skill.key);
  if (!lesson.targetSkills.every(matches) || lesson.items.some(item =>
    item.audio || item.attachment !== 'none' || !['short','long'].includes(item.input) || !item.skills.every(matches))) return;
  return {family,lesson,matches};
}

export async function ordinaryRevisitDraft(db: EvidenceDb, job: Job, result: PlanResult, context: PlanContext, target: Target) {
  const input = canonicalInput(result,context,target);
  if (!input) return;
  // Match the writer's 90-day duplicate window even when the planner's recent
  // lesson context has already dropped an older practice question.
  const {standard,transfer,reserve} = revisitPracticeOptions(input.family,input.lesson.items.length);
  if (!transfer) return {draft:replaceLesson(result,context,target,canonicalRevisitLesson(input.family,input.lesson,standard)),practice:standard};
  const prompts = new Set([...standard,...transfer,...reserve].map(([prompt])=>prompt));
  const options = new Map(await Promise.all([...prompts].map(async prompt=>[prompt,await promptHash(prompt)] as const)));
  const hashOf = ([prompt]: (typeof standard)[number]) => options.get(prompt)!;
  const {results = []} = await db.prepare(`SELECT DISTINCT prompt_hash FROM lesson_items
    WHERE learner_id=? AND subject_id=? AND created_at>=? AND prompt_hash IN (SELECT value FROM json_each(?))`)
    .bind(job.learner_id,target.subjectId,addDays(job.learning_day,-89),
      JSON.stringify([...options.values()])).all<{prompt_hash:string}>();
  const used = new Set(results.map(row=>row.prompt_hash));
  const preferred = standard.some(item=>used.has(hashOf(item))) ? transfer : standard;
  const practice = preferred.map(item=>{
    const hash=hashOf(item);
    if (used.has(hash)) return undefined;
    used.add(hash);
    return item;
  });
  const spare = reserve.filter(item=>!used.has(hashOf(item)));
  const selected = practice.map(item=>item ?? spare.shift());
  if (!selected.every(item=>item!==undefined)) return;
  const draft = replaceLesson(result,context,target,canonicalRevisitLesson(input.family,input.lesson,selected));
  return {draft,practice:selected};
}

function repeatsPrompt(a: string, b: string) {
  const first = normalizeErrorLabel(a).replace(/\p{N}+/gu, '#').split(' ');
  const second = normalizeErrorLabel(b).replace(/\p{N}+/gu, '#').split(' ');
  if (first.join(' ') === second.join(' ')) return true;
  const [shorter, longer] = first.length <= second.length ? [first, second] : [second, first];
  if (longer.length === shorter.length + 1 &&
      longer.some((_, removed) => shorter.every((word, i) => word === longer[i + Number(i >= removed)]))) return true;
  if (shorter.length < 5) return false;
  // Match a contiguous span with up to two word edits, including insertions
  // and deletions. The initial zero row allows an unrelated preamble.
  let distances = longer.map(() => 0);
  distances.unshift(0);
  for (const [i, word] of shorter.entries()) {
    const next = [i + 1];
    for (const [j, candidate] of longer.entries())
      next.push(Math.min(next[j] + 1, distances[j + 1] + 1, distances[j] + Number(candidate !== word)));
    distances = next;
  }
  return distances.some(distance => distance <= 2);
}

export async function errorRevisitVariantFor(db: EvidenceDb, job: Job, context: PlanContext, result: PlanResult,
  practice: NonNullable<Awaited<ReturnType<typeof ordinaryRevisitDraft>>>['practice'], consent?: TransferConsent) {
  const target = context.errorRevisitTarget;
  const variant = errorRevisitVariant.safeParse(result.errorRevisit);
  if (!target || !variant.success || !context.subjects.some(s=>s.subjectId===target.subjectId && s.slot.eligibleForPrimary)) return;
  const {itemId} = variant.data;
  const input = canonicalInput(result,context,target);
  if (!input) return;
  const {family,lesson,matches} = input;
  if ((lesson.kind!=='new' && lesson.kind!=='remediation') || lesson.items.length > family.maxRevisitItems) return;
  const item = lesson.items.find(i=>i.id===itemId);
  const last = lesson.stages.filter(stage=>stage.itemIds.length).at(-1);
  if (!item || lesson.items.at(-1)?.id!==item.id || last?.stage!=='independent' || last.itemIds.at(-1)!==item.id ||
      item.audio || item.attachment!=='none' || item.hints.length || item.skills.length!==1 || !matches(item.skills[0]) ||
      !lesson.targetSkills.some(matches) || (item.input!=='short' && item.input!=='long') || !item.rubric?.length || item.key ||
      (item.estMinutes!==undefined && item.estMinutes>3) ||
      !['explain','apply','transform','correct','create'].includes(item.activity)) return;
  if (context.languagePlan && !['de', 'de-DE'].includes(context.languagePlan.targetLanguage)) return;
  const rubric = compatibleRevisitCase(target,lesson,item,variant.data,matches);
  if (!rubric) return;
  if (context.goalAssignment && !result.goalAssignment?.scenario?.steps.some(step=>step.items.some(mapping=>
    mapping.id===itemId && mapping.modality===target.modality && matches(mapping.skill)))) return;
  if (!lesson.stages.slice(0,lesson.stages.indexOf(last)).some(stage=>stage.stage==='sheet')) return;
  const current = await readRevisitProof(db,job,target,consent);
  if (!current) return;
  const proposed = {candidate:variant.data,digest:await promptHash(variant.data.prompt)};
  const domain = target.modality === 'domain';
  const {results: history = []} = await db.prepare(`SELECT json_extract(i.payload,'$.prompt') AS prompt,
      (coalesce(i.prompt_hash=?,0) OR (i.lesson_id,i.item_id) IN (
        SELECT a.lesson_id,a.item_id FROM attempts a WHERE a.id IN (SELECT value FROM json_each(?)))) AS required
    FROM lesson_items i WHERE i.learner_id=? AND i.subject_id=? AND (required OR i.created_at>=?)
    ORDER BY required DESC,i.created_at DESC LIMIT 180`)
    .bind(domain ? null : proposed.digest,JSON.stringify(current.rows.map(row=>row.id)),job.learner_id,
      target.subjectId,addDays(job.learning_day,-89)).all<{prompt:string}>();
  const oldPrompts = [...lesson.items.map(i=>i.prompt),...history.map(i=>i.prompt)];
  let options: {candidate: (typeof family.cases)[number] | typeof variant.data; digest: string}[] = [proposed];
  const seen = new Set<string>();
  if (domain) {
    const alternatives = await Promise.all(family.cases.map(async candidate=>({
      candidate, digest:await promptHash(candidate.prompt),
    })));
    const {results: duplicates = []} = await db.prepare(`SELECT DISTINCT prompt_hash FROM lesson_items
      WHERE learner_id=? AND subject_id=? AND prompt_hash IN (SELECT value FROM json_each(?))`)
      .bind(job.learner_id,target.subjectId,JSON.stringify([proposed,...alternatives].map(entry=>entry.digest)))
      .all<{prompt_hash:string}>();
    for (const row of duplicates) seen.add(row.prompt_hash);
    // Only retry a compatible proposal that exactly matches a previously used
    // prompt. Keep rejecting unreviewed and near-copy proposals as before.
    if (seen.has(proposed.digest)) options = alternatives;
    oldPrompts.push(...practice.slice(0,-1).map(([prompt])=>prompt));
  }
  for (const {candidate,digest} of options) {
    if (seen.has(digest) || oldPrompts.some(old=>old && repeatsPrompt(candidate.prompt,old))) continue;
    if (isTransferPilot(target.reviewedCase) && !witnessFields(target.reviewedCase, candidate.prompt)) continue;
    const candidateRubric = candidate===variant.data ? rubric : compatibleRevisitCase(target,lesson,item,candidate,matches);
    if (!candidateRubric) continue;
    const replacement = canonicalRevisitLesson(family,lesson,practice,{itemId,variant:candidate,rubric:candidateRubric});
    return {draft:replaceLesson(result,context,target,replacement),target,itemId,promptDigest:digest,current,consent};
  }
}

function replaceLesson(original: PlanResult, context: PlanContext, target: Target, lesson: LessonPackageV3) {
  const result = structuredClone(original);
  for (const subject of result.subjects) {
    subject.reason = lesson.why;
    subject.progressSummary = lesson.objective;
  }
  if (context.languagePlan) {
    for (const entry of result.languagePlan?.assignments ?? [])
      if (entry.type==='reader' && entry.skill==='write') entry.lesson = lesson;
    if (result.languagePlan) result.languagePlan.reason = lesson.why;
  } else {
    const subject = result.subjects.find(entry=>entry.subjectId===target.subjectId)!;
    subject.primaryLesson = lesson;
    const scenario = result.goalAssignment?.scenario;
    if (scenario) {
      scenario.situation = lesson.title;
      scenario.objective = lesson.objective;
      scenario.output = 'Câu trả lời viết cho từng tình huống.';
      scenario.steps = scenario.steps.map(({items},index)=>({
        id:'step-'+(index+1), label:'Bước '+(index+1), reason:lesson.objective, items,
      }));
    }
  }
  delete result.errorRevisit;
  return result;
}

type Revisit = NonNullable<Awaited<ReturnType<typeof errorRevisitVariantFor>>>;

export function errorRevisitWrites(db: EvidenceDb, job: Job, token: string, revisit: Revisit) {
  const {target,itemId,promptDigest,current,consent} = revisit;
  const gate = 'EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND apply_token=?)';
  const suffix = ':error-revisit';
  const deliveryScope = `l.origin_job_id=? AND l.user_id=? AND l.subject_id=? AND l.assigned_date=?
    AND l.slot='primary' AND l.language_skill IS ?`;
  const deliveryParams = [job.id,job.learner_id,target.subjectId,job.learning_day,job.language_plan===1 ? 'write' : null];

  return {
    guard: db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?,EXISTS(SELECT 1 FROM (${patternsSql}) p WHERE p.id=? AND p.skill_id=? AND p.category=?
          AND p.label=? AND p.label_norm=? AND p.last_seen_at=? AND p.revision IS ?
          AND p.learning_purpose IS ? AND p.target_language IS ? AND p.framework IS ? AND p.instructions IS ?
          AND p.level IS ? AND p.curriculum IS ?
          ${isTransferPilot(target.reviewedCase) ? 'AND p.sensitivity IS ?' : ''})
        AND 2=(SELECT count(*) FROM (${evidenceSql}) live
          JOIN json_each(?) saved ON live.id=json_extract(saved.value,'$.id') AND live.day=json_extract(saved.value,'$.day')
          AND live.grade=json_extract(saved.value,'$.grade') AND live.result=json_extract(saved.value,'$.result')
          AND live.score=json_extract(saved.value,'$.score') AND live.verbatim=0 AND live.errors=json_extract(saved.value,'$.errors')
          AND live.diagnoses=json_extract(saved.value,'$.diagnoses'))
        AND NOT EXISTS(SELECT 1 FROM lesson_items WHERE learner_id=? AND subject_id=? AND prompt_hash=?)
        ${consent ? 'AND EXISTS(' + liveTransferConsentSql + ')' : ''}
      WHERE ${gate}`).bind(token+suffix,...patternParams(job),target.patternId,target.skillId,target.category,
        current.pattern.label,current.pattern.label_norm,current.pattern.last_seen_at,current.pattern.revision,
        current.pattern.learning_purpose,current.pattern.target_language,current.pattern.framework,current.pattern.instructions,
        current.pattern.level,current.pattern.curriculum,
        ...(isTransferPilot(target.reviewedCase) ? [current.pattern.sensitivity] : []),
        ...evidenceParams(job,current.pattern,target.modality),
        JSON.stringify(current.rows),job.learner_id,target.subjectId,promptDigest,
        ...(consent ? consentParams(consent) : []),job.id,token),
    receipt: db.prepare(`INSERT INTO lesson_error_revisits
      (learner_id,subject_id,learning_day,pattern_id,skill_id,job_id,lesson_id,item_id,prompt_hash,evidence_hash)
      SELECT l.user_id,l.subject_id,l.assigned_date,?,?,l.origin_job_id,l.id,i.item_id,i.prompt_hash,?
      FROM learning_lessons l JOIN lesson_items i ON i.lesson_id=l.id AND i.learner_id=l.user_id AND i.subject_id=l.subject_id
      WHERE ${deliveryScope} AND i.item_id=? AND i.prompt_hash=? AND i.stage='independent' AND i.stimulus='text'
        AND ? IN (SELECT value FROM json_each(i.skill_ids)) AND ${gate}`)
      .bind(target.patternId,target.skillId,target.evidenceHash,...deliveryParams,itemId,promptDigest,target.skillId,job.id,token),
    verify: db.prepare(`INSERT INTO ai_apply_guards(token,valid)
      SELECT ?,NOT EXISTS(SELECT 1 FROM learning_lessons l WHERE ${deliveryScope}
        AND NOT EXISTS(SELECT 1 FROM lesson_error_revisits r WHERE r.lesson_id=l.id AND r.job_id=l.origin_job_id))
        ${consent ? 'AND EXISTS(' + liveTransferConsentSql + ')' : ''}
      WHERE ${gate}`).bind(token+suffix+':saved',...deliveryParams,...(consent ? consentParams(consent) : []),job.id,token),
  };
}
