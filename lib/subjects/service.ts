import type { CanonicalProfileAccess } from './canonical-profile-access.ts';
import { canonicalStorageAdmission,editCanonicalNotebookProfile } from './canonical-profile.mjs';
import { normalizeNotebookSourceScope } from './source-scope-store.ts';
import { detectNotebookOnly, type SourceScope } from './source-scope.ts';
import { itemPolicy } from './item-kinds.ts';
import {frameworkFor,inferFramework} from '../roadmap/frameworks.ts';
import {listSteps} from '../roadmap/store.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { queueInitialPlan, type QueueBindings } from '../ai-jobs/queue.ts';
import { berlinDay } from '../daily-policy.ts';
import { goalWriterCohort } from '../ai-jobs/goal-policy.ts';
import { ApiError } from '../api-error.ts';
import type { SubjectInput, SubjectPatch } from './policy.ts';
import { insertClassifiedSubjectSql, insertGoalSubjectSql, insertSubjectSql, listSubjectsSql, newSubjectId, readSubjectSql, type SubjectLimits, type SubjectRow } from './sql.ts';

type Stmt = { bind(...values: unknown[]): Stmt; first<T = Record<string, unknown>>(): Promise<T | null>; all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>; run(): Promise<{ meta: { changes?: number } }> };
export type Db = { prepare(sql: string): Stmt };

export type SubjectView = {
  learnProfile?: boolean | "verify";
  id: string; title: string; template: SubjectRow['template']; sensitivity: SubjectRow['sensitivity']; goal: string; level: string;
  curriculum: string; instructions: string; openingBrief: string | null; limits: SubjectLimits; weight: number; status: SubjectRow['status']; systemKind: SubjectRow['system_kind']; aiEnabled: boolean;
  legacyTrack: SubjectRow['legacy_track']; progressSummary: string; progressUpdatedAt: string | null; revision: number;
  roadmap?: {title:string;objective:string;situation:string;skills:string[];mode:string}[];
  framework: ReturnType<typeof frameworkFor>;
  setupProtocol: 1 | 2; learningPurpose: NonNullable<SubjectRow['learning_purpose']> | null; targetLanguage: string | null;
  sourceScope: SourceScope; sourceScopeExplicit: boolean;
  skillCount: number; createdAt: string; updatedAt: string;
};

export function toView(row: SubjectRow & { skill_count?: number },seePrivate=false): SubjectView {
  const framework: SubjectView['framework'] = row.framework ? JSON.parse(row.framework) :
    (row.setup_protocol === 2 || row.opening_protocol === 1) ? frameworkFor({key:'milestones'}, '', '', '') : inferFramework(row.title,row.goal,row.curriculum);
  const { maxDifficulty, allowNewTopics, maxNewSkillsPerWeek, itemKinds } = JSON.parse(row.limits) as SubjectLimits;
  return {
    id: row.id, title: row.title, template: row.template, sensitivity: row.sensitivity, goal: seePrivate ? row.profile_text ?? row.goal : row.goal, level: row.level,
    curriculum: row.curriculum, openingBrief: row.opening_brief, instructions: row.instructions ?? '', limits: { maxDifficulty, allowNewTopics, maxNewSkillsPerWeek, ...(itemKinds ? { itemKinds } : {}) }, weight: row.weight, status: row.status, systemKind: row.system_kind ?? null,
    roadmap: JSON.parse(row.roadmap ?? '[]'),
    framework, setupProtocol: row.setup_protocol ?? 1, learningPurpose: row.learning_purpose ?? null, targetLanguage: row.target_language ?? null,
    aiEnabled: row.ai_enabled === 1, legacyTrack: row.legacy_track, progressSummary: row.progress_summary,
    progressUpdatedAt: row.progress_updated_at, revision: row.revision, skillCount: Number(row.skill_count ?? 0),
    sourceScope: row.source_scope ?? 'supplemental', sourceScopeExplicit: row.source_scope != null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const withSkillCount = (sql: string) => sql.replace('SELECT *', 'SELECT subjects.*, (SELECT COUNT(*) FROM skills WHERE skills.subject_id = subjects.id AND skills.status <> \'retired\') AS skill_count');

export async function listSubjects(db: Db, learnerId: string, persistScope = true) {
  const { results = [] } = await db.prepare(withSkillCount(listSubjectsSql)).bind(learnerId).all<SubjectRow & { skill_count: number }>();
  return Promise.all(results.map(async row => toView(row.source_scope_review_pending
    ? { ...row, source_scope: persistScope ? await normalizeNotebookSourceScope(db, learnerId, row) :
      row.source_scope ?? (detectNotebookOnly([row.opening_brief, row.goal, row.instructions].filter(Boolean).join('\n')) ? 'notebook' : null) }
    : row)));
}

export async function getSubject(db: Db, learnerId: string, id: string) {
  const row = await db.prepare(withSkillCount(readSubjectSql)).bind(id, learnerId).first<SubjectRow & { skill_count: number }>();
  if (!row) throw new ApiError(404, 'Không tìm thấy sổ.');
  if (row.source_scope_review_pending) row.source_scope = await normalizeNotebookSourceScope(db,learnerId,row);
  return row;
}

export async function privateSubjectView(db: Db,row: SubjectRow & {skill_count?:number}, access:CanonicalProfileAccess|null) {
  const seePrivate=!!(access&&await db.prepare(`SELECT 1 WHERE ${access.sql}`).bind(...access.params).first());
  return toView(row,seePrivate);
}
export async function subjectWithRoadmap(db:Db,learnerId:string,id:string,access:CanonicalProfileAccess|null=null){
  const [subject,steps]=await Promise.all([getSubject(db,learnerId,id).then(row=>privateSubjectView(db,row,access)),listSteps(db,learnerId,id)]);
  if(steps.length)subject.roadmap=steps.filter(step=>step.status!=='retired');
  return {subject,steps};
}

type CreateOptions = { classifyOnOpen?: boolean; goalOpening?: boolean };

export async function createSubject(db: Db, learnerId: string, createdBy: string, input: SubjectInput, now = new Date(), options: CreateOptions = {}) {
  const id = newSubjectId();
  const stamp = now.toISOString();
  const goal = options.goalOpening && !input.legacyTrack;
  const classify = !goal && options.classifyOnOpen && !input.legacyTrack;
  if (!goal && !classify && input.limits.itemKinds &&
      input.limits.itemKinds.length < itemPolicy(inferFramework(input.title, input.goal, input.curriculum).key).minimum)
    throw new ApiError(400, 'Chuẩn học này cần ít nhất hai dạng câu.');
  try {
    await db.prepare(goal ? insertGoalSubjectSql : classify ? insertClassifiedSubjectSql : insertSubjectSql).bind(id, learnerId, input.title, input.template, input.sensitivity, input.goal, input.level, input.curriculum,
      JSON.stringify(input.limits), input.weight, input.legacyTrack ? 'active' : 'setup', input.legacyTrack ?? null, createdBy, stamp, stamp, input.legacyTrack ? null : input.goal || null, input.sourceScope ?? (detectNotebookOnly(input.goal) ? 'notebook' : null), ...(classify ? [input.title] : [])).run();
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new ApiError(409, input.legacyTrack ? 'Sổ này đã có trên kệ.' : 'Đã có sổ cùng tên.');
    throw error;
  }
  return toView(await getSubject(db, learnerId, id));
}

export async function openNotebook(db: EvidenceDb, bindings: QueueBindings, learnerId: string, createdBy: string, input: SubjectInput, now = new Date(), options: CreateOptions = {}) {
  const goalOpening = goalWriterCohort(bindings, berlinDay(now)).includes(learnerId);
  const subject = await createSubject(db, learnerId, createdBy, input, now, { ...options, goalOpening });
  if (subject.status === 'setup') {
    await queueInitialPlan(db, bindings, learnerId, subject.id, now).catch((error) =>
      console.error('Initial plan job not queued:', error instanceof Error ? error.message : error),
    );
  }
  return subject;
}

const columns: Record<string, string> = {
  title: 'title', template: 'template', sensitivity: 'sensitivity', goal: 'goal', level: 'level', curriculum: 'curriculum', instructions: 'instructions',
  limits: 'limits', weight: 'weight', status: 'status', aiEnabled: 'ai_enabled', sourceScope: 'source_scope',
};

/** Optimistic concurrency: the patch applies only to the revision the editor saw. */
export async function updateSubject(db: Db, learnerId: string, id: string, patch: SubjectPatch, now = new Date(), access:CanonicalProfileAccess|null=null) {
  const current = await getSubject(db, learnerId, id);
  if (current.revision !== patch.revision) throw new ApiError(409, 'Sổ đã thay đổi ở nơi khác. Tải lại rồi sửa tiếp.');
  if (patch.status && current.opening_protocol === 1 && (patch.status === 'active' || patch.status === 'setup')) {
    const initialized = await db.prepare(`SELECT 1 FROM goal_assignments a JOIN ai_jobs j ON j.id=a.job_id
      WHERE a.learner_id=? AND a.subject_id=? AND j.purpose='initial'`).bind(learnerId,id).first();
    if (patch.status === 'setup' && initialized) throw new ApiError(409, 'Sổ đã có bài đầu tiên.');
    if (patch.status === 'active' && !initialized) {
      if (current.status !== 'paused') throw new ApiError(409, 'Sổ cần có bài đầu tiên trước khi mở.');
      patch = { ...patch, status: 'setup' };
    }
  }
  if (patch.status === 'setup' && current.setup_protocol === 2 && current.learning_purpose)
    throw new ApiError(409, 'Sổ đã có bài đầu tiên.');
  if (patch.status === 'active' && current.setup_protocol === 2 && !current.learning_purpose) {
    if (current.status !== 'paused') throw new ApiError(409, 'Sổ cần có bài đầu tiên trước khi mở.');
    patch = { ...patch, status: 'setup' };
  }
  const profileChange=patch.goal===undefined?null:
    editCanonicalNotebookProfile(patch.goal,current.profile_auto_assessment??null,current.profile_private_layout===1);
  if (!patch.sourceScope && !current.source_scope && detectNotebookOnly([profileChange?.guidance, patch.instructions].filter(Boolean).join('\n')))
    patch = { ...patch, sourceScope: 'notebook' };
  const view = toView(current);
  const framework = patch.framework
    ? frameworkFor(patch.framework, current.title, current.goal, patch.curriculum ?? current.curriculum)
    : view.framework;
  const kinds = patch.limits?.itemKinds ?? view.limits.itemKinds;
  if (kinds && kinds.length < itemPolicy(framework.key).minimum)
    throw new ApiError(400, 'Chuẩn học này cần ít nhất hai dạng câu.');
  const sets: string[] = [];
  const values: unknown[] = [];
  let protectedEdit=false, needsAdmission=false;
  // A deleted notebook keeps its history but frees its name, so the same title can be opened again.
  if (patch.status === 'archived' && current.status !== 'archived')
    patch = { ...patch, title: `${current.title.slice(0, 50)} (đã xoá ${now.toISOString().slice(0, 10)} ${id.slice(-4)})` };
  for (const [key, column] of Object.entries(columns)) {
    if (!(key in patch)) continue;
    if(key==='goal'){
      const change=profileChange!;
      protectedEdit=change.privateLayout||current.profile_private_layout===1||current.profile_auto_assessment!=null;
      if(protectedEdit&&!access)throw new ApiError(403,'Hãy xác minh trên chính hồ sơ này để sửa nội dung riêng.','profile_personal_sign_in');
      const existingPrivate=current.profile_text!=null;
      const admit=existingPrivate||!!await db.prepare(`SELECT 1 WHERE ${canonicalStorageAdmission}`).bind().first();
      if(protectedEdit&&!admit)throw new ApiError(409,'Chưa thể lưu nội dung riêng ở bản này.','profile_admission_off');
      if(admit){
        needsAdmission=!existingPrivate;
        sets.push('profile_text = ?','goal = ?','profile_private_layout = ?','profile_auto_assessment = ?','profile_edited = 1');
        values.push(change.text,change.guidance,Number(change.privateLayout),change.autoAssessment);
      }else{
        sets.push('goal = ?','profile_edited = 1'); values.push(change.guidance);
      }
      continue;
    }
    const value = (patch as Record<string, unknown>)[key];
    sets.push(`${column} = ?`);
    values.push(key === 'limits' ? JSON.stringify(value) : key === 'aiEnabled' ? (value ? 1 : 0) : value);
  }
  if(patch.framework){
    sets.push('framework = ?','topic_key = ?','roadmap_replan = 1');
    values.push(JSON.stringify(framework),framework.topicKey);
  }
  try {
    const result = await db.prepare(`UPDATE subjects SET ${sets.join(', ')}, revision = revision + 1, updated_at = ?
      WHERE id = ? AND learner_id = ? AND revision = ?${protectedEdit ? ' AND '+access!.sql : ''}${needsAdmission ? ' AND '+canonicalStorageAdmission : ''}`)
      .bind(...values, now.toISOString(), id, learnerId, patch.revision,...(protectedEdit ? access!.params : [])).run();
    if (!result.meta.changes) throw new ApiError(409, 'Sổ đã thay đổi ở nơi khác. Tải lại rồi sửa tiếp.');
  } catch (error) {
    if (String(error).includes('UNIQUE')) throw new ApiError(409, 'Đã có sổ cùng tên.');
    throw error;
  }
  return privateSubjectView(db,await getSubject(db, learnerId, id),access);
}
