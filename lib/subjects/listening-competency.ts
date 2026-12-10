import { skillIdForKey } from '../hash.ts';
import { notebookLanguageSql } from './intent.ts';
import type { Db } from './service.ts';
import { supplementalGoalAudioSql } from '../ai-jobs/source-authority.ts';

/**
 * Owner-authored listening competencies, keyed by the notebook's declared language.
 * This is skill availability only: seeding grants no provider, audio or profile authority.
 */
const seeded = {
  'de-DE': {
    key: 'de-listening-comprehension',
    name: 'Nghe hiểu tiếng Đức',
    description: 'Xác định ý chính, ý định của người nói và chi tiết quan trọng khi nghe tiếng Đức trong tình huống quen thuộc.',
  },
} as const;

export const germanListeningCompetency = seeded['de-DE'];
export type SeededListeningCompetency = (typeof seeded)[keyof typeof seeded];

export function seededListeningCompetency(locale: string | null | undefined): SeededListeningCompetency | null {
  return locale && Object.hasOwn(seeded, locale) ? seeded[locale as keyof typeof seeded] : null;
}

export type ListeningSeedState = 'added' | 'present' | 'unsupported' | 'busy' | 'conflict' | 'full' | 'history' | 'changed';
type SeedJob = { id: string; learner_id: string; subject_id: string | null };
type Scope = { revision: number; locale: string; busy: number; skill_count: number };

const localeSql = notebookLanguageSql('s');
const eligibleSubject = `
  FROM subjects s JOIN user u ON u.id=s.learner_id
  JOIN learner_settings ls ON ls.user_id=u.id
  LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
`;
// Protected profiles, strict-source books and books with speech off are never seeded.
const eligibility = `WHERE s.id=? AND s.learner_id=? AND u.status='active' AND ls.role='adult'
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)
    AND s.status='active' AND s.system_kind IS NULL AND s.sensitivity='normal'
    AND s.source_scope_review_pending=0 AND coalesce(s.source_scope,'supplemental')='supplemental'
    AND coalesce(c.tts_enabled,1)=1 AND ${localeSql} IN (${Object.keys(seeded).map(locale => `'${locale}'`).join(',')})`;

// Only the triggering daily job may be pending, and it must not be leased yet: a leased
// snapshot or another pending plan may already depend on the subject revision.
const busy = `(NOT EXISTS(SELECT 1 FROM ai_jobs own WHERE own.id=? AND own.learner_id=s.learner_id AND own.subject_id=s.id
    AND own.kind='plan' AND own.purpose='daily' AND own.status='queued')
  OR EXISTS(SELECT 1 FROM ai_jobs j WHERE j.learner_id=s.learner_id AND (j.subject_id=s.id OR j.subject_id IS NULL)
    AND j.kind='plan' AND j.status IN ('queued','leased') AND j.id<>?))`;

// The context includes active, planned and retired skills.
const skillCount = '(SELECT count(*) FROM skills sk WHERE sk.subject_id=s.id)';

const matchesSkill = "ref.value IN (candidate.id,candidate.key,'key:'||candidate.key)";
const historicalSkillReference = `
  EXISTS(SELECT 1 FROM skills sk WHERE sk.id=candidate.id)
  OR EXISTS(SELECT 1 FROM lesson_items i WHERE i.learner_id=s.learner_id AND i.subject_id=s.id AND (
    EXISTS(SELECT 1 FROM json_each(i.skill_ids) ref WHERE ${matchesSkill})
    OR EXISTS(SELECT 1 FROM json_tree(i.payload,'$.rubric') ref WHERE ref.key='skill' AND ${matchesSkill})
  ))
  OR EXISTS(SELECT 1 FROM attempts a JOIN json_each(a.skill_ids) ref
    WHERE a.learner_id=s.learner_id AND a.subject_id=s.id AND ${matchesSkill})
  OR EXISTS(SELECT 1 FROM learning_lessons l JOIN json_tree(l.payload) ref
    WHERE l.user_id=s.learner_id AND l.subject_id=s.id AND ${matchesSkill}
      AND (ref.path='$.targetSkills'
        OR ((ref.fullkey GLOB '$.items[[]*' OR ref.fullkey GLOB '$.stages[[]*')
          AND (ref.path GLOB '*.skills' OR (ref.key='skill' AND ref.path GLOB '*.rubric[[]*[]]')))))
  OR EXISTS(SELECT 1 FROM roadmap_steps r JOIN json_each(r.skill_ids) ref
    WHERE r.learner_id=s.learner_id AND r.subject_id=s.id AND ${matchesSkill})
  OR EXISTS(SELECT 1 FROM skills sk JOIN json_each(sk.prerequisites) ref
    WHERE sk.subject_id=s.id AND ${matchesSkill})`;

/** The exact seeded row: any edit, retirement or move makes it a different skill. */
export const exactSeededSkillSql = (alias: string) => `${alias}.id=? AND ${alias}.key=? AND ${alias}.name=? AND ${alias}.description=?
  AND ${alias}.status='active' AND ${alias}.origin='user' AND ${alias}.prerequisites='[]'`;

export async function exactSeededSkillArgs(subjectId: string, competency: SeededListeningCompetency) {
  return [await skillIdForKey(subjectId, competency.key), competency.key, competency.name, competency.description];
}

async function readSeed(db: Db, job: SeedJob & { subject_id: string }) {
  const subject = await db.prepare(`SELECT s.revision,${localeSql} AS locale,${busy} AS busy,${skillCount} AS skill_count
    ${eligibleSubject} ${eligibility}`).bind(job.id, job.id, job.subject_id, job.learner_id).first<Scope>();
  const competency = seededListeningCompetency(subject?.locale);
  if (!subject || !competency) return null;
  const id = await skillIdForKey(job.subject_id, competency.key);
  const existing = await db.prepare(`SELECT id FROM skills sk WHERE sk.subject_id=? AND sk.learner_id=? AND ${exactSeededSkillSql('sk')}`)
    .bind(job.subject_id, job.learner_id, id, competency.key, competency.name, competency.description).first<{ id: string }>();
  const taken = existing ? null : await db.prepare('SELECT 1 FROM skills WHERE subject_id=? AND (key=? OR id=?)')
    .bind(job.subject_id, competency.key, id).first();
  const state: ListeningSeedState | 'available' = existing ? 'present' : taken ? 'conflict' : subject.skill_count >= 120 ? 'full' : subject.busy ? 'busy' : 'available';
  return { ...subject, id, competency, state };
}

type MutationDb = Db & { batch(statements: ReturnType<Db['prepare']>[]): Promise<{ meta: { changes?: number } }[]> };
const insertCompetency = `WITH candidate(id,key) AS (VALUES (?,?))
  INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
  SELECT candidate.id,s.id,s.learner_id,candidate.key,?,?,
    min(120,coalesce((SELECT max(sk.path_order) FROM skills sk WHERE sk.subject_id=s.id),0)+1),
    '[]','active','user',?,? ${eligibleSubject} CROSS JOIN candidate ${eligibility}
  AND ${localeSql}=? AND s.revision=? AND ${skillCount}<120 AND NOT (${historicalSkillReference})`;

/**
 * Server-side, idempotent seeding for one queued daily job. The caller decides authorization;
 * this rechecks every profile and notebook safeguard inside the atomic insert and never
 * edits, retires or replaces an existing skill, lesson, answer or grade.
 */
export async function seedListeningCompetency(db: MutationDb, job: SeedJob, now = new Date()): Promise<ListeningSeedState> {
  if (!job.subject_id) return 'unsupported';
  const scoped = { ...job, subject_id: job.subject_id };
  const current = await readSeed(db, scoped);
  if (!current) return 'unsupported';
  if (current.state !== 'available') return current.state;
  const { id, competency, revision } = current;
  const stamp = now.toISOString();
  const [insert] = await db.batch([
    db.prepare(`${insertCompetency} AND NOT ${busy}
      ON CONFLICT(subject_id,key) DO NOTHING`)
      .bind(id, competency.key, competency.name, competency.description, stamp, stamp,
        scoped.subject_id, scoped.learner_id, current.locale, revision, job.id, job.id),
    db.prepare(`UPDATE subjects SET revision=revision+1,updated_at=?
      WHERE id=? AND learner_id=? AND revision=? AND changes()=1`).bind(stamp, scoped.subject_id, scoped.learner_id, revision),
  ]);
  if (insert.meta.changes === 1) return 'added';

  // Another worker may have seeded the same competency while this one was in flight.
  const latest = await readSeed(db, scoped);
  if (latest?.state === 'present') return 'present';
  if (latest?.state === 'available' && latest.revision === revision) return 'history';
  return !latest || latest.state === 'available' ? 'changed' : latest.state;
}

/** Add one canonical row under the fixed request's already verified book and audio authority. */
export async function seedGermanListeningForRequest(db: Db, job: SeedJob & { subject_id: string }, revision: number,
  request: { text: string; metadata: string }, now: Date) {
  const stamp = now.toISOString();
  // Queued plans have no snapshot. Any leased plan for this book can already
  // depend on its skill list. Keep the notebook revision and its existing book pin.
  await db.prepare(`${insertCompetency}
    AND EXISTS(SELECT 1 FROM ai_jobs own JOIN learner_requests r ON r.id=own.ref_id AND r.job_id=own.id
      WHERE own.id=? AND own.subject_id=s.id AND own.learner_id=s.learner_id AND own.status='queued'
        AND own.expires_at>? AND own.kind='plan' AND own.purpose='request' AND own.assignment_protocol=1
        AND own.language_plan=0 AND own.adaptive=1 AND r.subject_id=s.id AND r.learner_id=s.learner_id
        AND r.kind='extra_practice' AND r.status='in_job' AND r.text=? AND r.metadata=?
        AND ${supplementalGoalAudioSql('own','s')})
    AND NOT EXISTS(SELECT 1 FROM ai_jobs j WHERE j.learner_id=s.learner_id AND (j.subject_id=s.id OR j.subject_id IS NULL)
      AND j.kind='plan' AND j.status='leased')
    ON CONFLICT(subject_id,key) DO NOTHING`)
    .bind(...await exactSeededSkillArgs(job.subject_id, germanListeningCompetency), stamp, stamp,
      job.subject_id, job.learner_id, 'de-DE', revision, job.id, stamp, request.text, request.metadata).run();
}
