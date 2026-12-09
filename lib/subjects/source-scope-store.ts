import type { Db } from './service.ts';
import { detectNotebookOnly, type SourceScope } from './source-scope.ts';

type ScopeRow = {
  id: string;
  revision: number;
  opening_brief?: string | null;
  goal?: string;
  instructions?: string;
  source_scope?: SourceScope | null;
  source_scope_review_pending?: number;
};

export async function normalizeNotebookSourceScope(db: Db, learnerId: string, subject: ScopeRow): Promise<SourceScope | null> {
  if (!subject.source_scope_review_pending) return subject.source_scope ?? null;
  const scope = subject.source_scope ?? (detectNotebookOnly(
    [subject.opening_brief, subject.goal, subject.instructions].filter(Boolean).join('\n'),
  ) ? 'notebook' : null);
  const updated = await db.prepare(`UPDATE subjects
    SET source_scope=?,source_scope_review_pending=0
    WHERE id=? AND learner_id=? AND revision=? AND source_scope_review_pending=1`)
    .bind(scope,subject.id,learnerId,subject.revision).run();
  if (updated.meta.changes) return scope;
  const current = await db.prepare(`SELECT id,revision,opening_brief,goal,instructions,source_scope,source_scope_review_pending
    FROM subjects WHERE id=? AND learner_id=?`).bind(subject.id,learnerId).first<ScopeRow>();
  return current ? normalizeNotebookSourceScope(db,learnerId,current) : null;
}
