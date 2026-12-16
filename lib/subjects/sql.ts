import type { SourceScope } from './source-scope.ts';
import { randomId, sha256Hex } from '../hash.ts';
import type { ItemKind } from './item-kinds.ts';
import type { LearningTrack } from '../daily-policy.ts';

export type SubjectTemplate = 'skill' | 'reading';
export type SubjectSensitivity = 'normal' | 'clinical' | 'child_dev';
export type SubjectStatus = 'setup' | 'active' | 'paused' | 'archived';
export type SubjectLimits = { maxDifficulty: number; allowNewTopics: boolean; maxNewSkillsPerWeek: number; itemKinds?: ItemKind[] };

export type SubjectRow = {
  id: string; learner_id: string; title: string; template: SubjectTemplate; sensitivity: SubjectSensitivity;
  goal: string; profile_text?: string | null; profile_private_layout?: number; profile_auto_assessment?: string | null; profile_review_week?: string | null; opening_brief: string | null; level: string; curriculum: string; instructions?: string; limits: string; weight: number; status: SubjectStatus;
  ai_enabled: number; system_kind: string | null; legacy_track: LearningTrack | null; progress_summary: string; roadmap?: string; framework?:string|null; topic_key?:string|null; progress_updated_at: string | null;
  source_scope?: SourceScope | null; source_scope_review_pending?: number;
  revision: number; created_by: string; created_at: string; updated_at: string;
  setup_protocol?: 1 | 2; opening_protocol?: 0 | 1; opening_title?: string | null;
  learning_purpose?: 'knowledge' | 'language' | null; target_language?: string | null;
};

/** Custom notebooks use the same planner. Keep the named pilot for older deployments. */
export function usesAdaptivePlan(id: string, legacyTrack: string | null, pilotId?: string) {
  return legacyTrack === null || id === pilotId;
}

export const DEFAULT_LIMITS: SubjectLimits = { maxDifficulty: 3, allowNewTopics: true, maxNewSkillsPerWeek: 5 };

/** How each legacy track maps onto a notebook; mirrors the backfill in drizzle/0007_subjects.sql. */
export const legacyTrackDefaults: Record<LearningTrack, { template: SubjectTemplate; sensitivity: SubjectSensitivity }> = {
  Deutsch: { template: 'skill', sensitivity: 'normal' },
  AI: { template: 'reading', sensitivity: 'normal' },
  MTB: { template: 'reading', sensitivity: 'clinical' },
  Cardio: { template: 'reading', sensitivity: 'clinical' },
  Bột: { template: 'reading', sensitivity: 'child_dev' },
};

export function newSubjectId() {
  return randomId('sub_');
}

export async function exploreSubjectId(learnerId: string) {
  return 'sub_' + (await sha256Hex('explore:' + learnerId)).slice(0, 20);
}

export const listSubjectsSql = `SELECT * FROM subjects WHERE learner_id = ? AND status <> 'archived' ORDER BY weight DESC, created_at, title`;
export const readSubjectSql = 'SELECT * FROM subjects WHERE id = ? AND learner_id = ?';
function notebookInsertSql(protocol: "default" | "classified" | "goal") {
  return `INSERT INTO subjects
 (id, learner_id, title, template, sensitivity, goal, level, curriculum, limits, weight, status, ai_enabled, legacy_track, created_by, created_at, updated_at, opening_brief, source_scope${protocol === 'classified' ? ',setup_protocol,opening_title' : protocol === 'goal' ? ',opening_protocol' : ''})
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?${protocol === 'classified' ? ',2,?' : protocol === 'goal' ? ',1' : ''})`;
}

export const insertSubjectSql = notebookInsertSql('default');
export const insertClassifiedSubjectSql = notebookInsertSql('classified');

export const insertGoalSubjectSql = notebookInsertSql('goal');
