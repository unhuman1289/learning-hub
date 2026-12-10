import { ApiError } from '../api-error.ts';
import { skillIdForKey } from '../hash.ts';
import { notebookLanguageSql } from './intent.ts';
import type { Db } from './service.ts';

const curriculum = {
  key: 'de-listening-comprehension',
  name: 'Nghe hiểu tiếng Đức',
  description: 'Xác định ý chính, ý định của người nói và chi tiết quan trọng khi nghe tiếng Đức trong tình huống quen thuộc.',
} as const;

export type ListeningCompetencyState = 'available' | 'added' | 'busy' | 'conflict' | 'full' | null;
type Scope = { revision: number; busy: number; skill_count: number };

const localeSql = notebookLanguageSql('s');
const eligibleSubject = `
  FROM subjects s JOIN user u ON u.id=s.learner_id
  JOIN learner_settings ls ON ls.user_id=u.id
  LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
`;
const eligibility = `WHERE s.id=? AND s.learner_id=? AND u.status='active' AND ls.role='adult'
    AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)
    AND s.status='active' AND s.system_kind IS NULL AND s.sensitivity='normal'
    AND s.source_scope_review_pending=0 AND coalesce(s.source_scope,'supplemental')='supplemental'
    AND coalesce(c.tts_enabled,1)=1 AND ${localeSql}='de-DE'`;

// A pending notebook or shelf-wide plan may already depend on the subject revision.
const pendingPlan = `EXISTS(SELECT 1 FROM ai_jobs j WHERE j.learner_id=s.learner_id
  AND (j.subject_id=s.id OR j.subject_id IS NULL) AND j.kind='plan' AND j.status IN ('queued','leased'))`;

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

async function readCompetency(db: Db, actor: string, subjectId: string) {
  const subject = await db.prepare(`SELECT s.revision,${pendingPlan} AS busy,${skillCount} AS skill_count ${eligibleSubject} ${eligibility}`)
    .bind(subjectId, actor).first<Scope>();
  if (!subject) return null;
  const id = await skillIdForKey(subjectId, curriculum.key);
  const existing = await db.prepare(`SELECT id,learner_id,name,description,status,origin,prerequisites
    FROM skills WHERE subject_id=? AND key=?`).bind(subjectId, curriculum.key).first<{
    id: string; learner_id: string; name: string; description: string; status: string; origin: string; prerequisites: string;
  }>();
  const exact = existing?.id === id && existing.learner_id === actor && existing.name === curriculum.name &&
    existing.description === curriculum.description && existing.status === 'active' && existing.origin === 'user' &&
    existing.prerequisites === '[]';
  const state: NonNullable<ListeningCompetencyState> = exact ? 'added'
    : existing ? 'conflict' : subject.skill_count >= 120 ? 'full' : subject.busy ? 'busy' : 'available';
  return { ...subject, id, state };
}

export async function listeningCompetencyState(db: Db, actor: string, subjectId: string): Promise<ListeningCompetencyState> {
  return (await readCompetency(db, actor, subjectId))?.state ?? null;
}

type MutationDb = Db & { batch(statements: ReturnType<Db['prepare']>[]): Promise<{ meta: { changes?: number } }[]> };

export async function addListeningCompetency(db: MutationDb, actor: string, subjectId: string, revision: number, now = new Date()) {
  const current = await readCompetency(db, actor, subjectId);
  if (!current) throw new ApiError(404, 'Sổ này chưa hỗ trợ thêm kỹ năng Nghe hiểu.');
  if (current.state === 'added') return { skillId: current.id };
  if (current.state === 'conflict') throw new ApiError(409, 'Sổ đã có một kỹ năng khác dùng cho mục tiêu Nghe hiểu.');
  if (current.revision !== revision) throw new ApiError(409, 'Sổ vừa thay đổi. Tải lại rồi thử lại.');
  if (current.state === 'busy') throw new ApiError(409, 'Sổ đang chuẩn bị bài mới. Thêm kỹ năng sau khi bài sẵn sàng.');
  if (current.state === 'full') throw new ApiError(409, 'Sổ đã đạt giới hạn 120 kỹ năng.');
  const { id } = current;
  const stamp = now.toISOString();
  const [insert] = await db.batch([
    db.prepare(`WITH candidate(id,key) AS (VALUES (?,?))
      INSERT INTO skills(id,subject_id,learner_id,key,name,description,path_order,prerequisites,status,origin,created_at,updated_at)
      SELECT candidate.id,s.id,s.learner_id,candidate.key,?,?,
        min(120,coalesce((SELECT max(sk.path_order) FROM skills sk WHERE sk.subject_id=s.id),0)+1),
        '[]','active','user',?,? ${eligibleSubject} CROSS JOIN candidate ${eligibility}
      AND s.revision=? AND ${skillCount}<120 AND NOT ${pendingPlan} AND NOT (${historicalSkillReference})
      ON CONFLICT(subject_id,key) DO NOTHING`)
      .bind(id, curriculum.key, curriculum.name, curriculum.description, stamp, stamp, subjectId, actor, revision),
    db.prepare(`UPDATE subjects SET revision=revision+1,updated_at=?
      WHERE id=? AND learner_id=? AND revision=? AND changes()=1`).bind(stamp, subjectId, actor, revision),
  ]);
  if (insert.meta.changes === 1) return { skillId: id };

  // Another tab may have added the same competency while this request was in flight.
  const latest = await readCompetency(db, actor, subjectId);
  if (latest?.state === 'added' && latest.id === id) return { skillId: id };
  if (latest?.state === 'available' && latest.revision === revision)
    throw new ApiError(409, 'Lịch sử sổ đã dùng mã kỹ năng Nghe hiểu này.');
  throw new ApiError(409, 'Sổ vừa thay đổi. Tải lại rồi thử lại.');
}
