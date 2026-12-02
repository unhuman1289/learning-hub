import type { EvidenceDb } from './evidence/submit.ts';

export type AiControlBindings = {
  OPENAI_ENABLED?: string;
  OPENAI_SUBJECT_IDS?: string;
  OPENAI_TTS_SUBJECT_IDS?: string;
};

export async function initializeAiControls(db: EvidenceDb, _env: AiControlBindings) {
  await db.prepare('INSERT OR IGNORE INTO ai_control_initialization(id,initialized_at) VALUES(1,?)').bind(new Date().toISOString()).run();
}

export async function aiSubjects(db: EvidenceDb, env: AiControlBindings, tts = false) {
  if (env.OPENAI_ENABLED !== 'true') return [];
  await initializeAiControls(db, env);
  const { results = [] } = await db.prepare(tts
    ? 'SELECT s.id AS subject_id FROM subjects s LEFT JOIN ai_subject_controls c ON c.subject_id=s.id WHERE coalesce(c.tts_enabled,1)=1'
    : 'SELECT id AS subject_id FROM subjects').all<{subject_id:string}>();
  return results.map(row => row.subject_id);
}

export async function aiSubjectEnabled(db: EvidenceDb, env: AiControlBindings, subjectId: string) {
  if (env.OPENAI_ENABLED !== 'true') return false;
  const row = await db.prepare('SELECT 1 FROM subjects WHERE id=?').bind(subjectId).first();
  return !!row;
}

export async function setAiControls(db: EvidenceDb, env: AiControlBindings, subjectId: string, values: {ttsEnabled: boolean}, actor: string) {
  await initializeAiControls(db, env);
  const now = new Date().toISOString(), value = Number(values.ttsEnabled);
  await db.batch([
    db.prepare(`INSERT INTO ai_control_log(id,subject_id,field,old_value,new_value,changed_by,changed_at)
      SELECT lower(hex(randomblob(16))), s.id, 'tts_enabled', coalesce(c.tts_enabled,1), ?, ?, ? FROM subjects s
      LEFT JOIN ai_subject_controls c ON c.subject_id=s.id WHERE s.id=? AND coalesce(c.tts_enabled,1)<>?`)
      .bind(value, actor, now, subjectId, value),
    db.prepare(`INSERT INTO ai_subject_controls(subject_id,openai_enabled,tts_enabled,updated_by,updated_at)
      SELECT id,1,?,?,? FROM subjects WHERE id=?
      ON CONFLICT(subject_id) DO UPDATE SET tts_enabled=excluded.tts_enabled,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .bind(value, actor, now, subjectId),
  ]);
}
