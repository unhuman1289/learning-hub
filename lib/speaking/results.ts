import { notebookLanguageSql } from '../subjects/intent.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { ApiError } from '../api-error.ts';
import { assessesRescheduling, speakingAssessment, type SpeakingScenario } from './contracts.ts';
import { classifyDiscussionEvidence, classifySpeakingEvidence, discussionFeedback, speakingFeedback, type SpeakingEvidence } from './evidence.ts';
import { resolveSpeakingNotebook, type StoredCall } from './store.ts';

type Summary = {
  id:string; subjectId:string; assignmentId:string|null; locale:string; title:string;
  level:string; feedback:string; finishedAt:string; completedAssignment:number;
};
const columns = `id,subject_id AS subjectId,assignment_id AS assignmentId,locale,title,
  level,feedback,finished_at AS finishedAt,completed_assignment AS completedAssignment`;

export function readSpeakingResult(db:EvidenceDb,learner:string,id:string) {
  return db.prepare(`SELECT ${columns} FROM speaking_history WHERE id=? AND learner_id=?`).bind(id,learner).first<Summary>();
}

export async function listSpeakingResults(db:EvidenceDb,learner:string,subjectId:string) {
  const {results=[]}=await db.prepare(`SELECT ${columns} FROM speaking_history
    WHERE learner_id=? AND subject_id=? AND NOT EXISTS (
      SELECT 1 FROM speaking_calls c WHERE c.id=speaking_history.id AND c.owner_permit_hash IS NOT NULL
    ) ORDER BY finished_at DESC,id DESC LIMIT 50`).bind(learner,subjectId).all<Summary>();
  return results;
}

export async function saveSpeakingResult(db:EvidenceDb,call:StoredCall,evidence:SpeakingEvidence,
  answer:string|null,complete:boolean,now:Date) {
  const existing=await readSpeakingResult(db,call.learner_id,call.id);
  if (existing) return existing;
  const scenario=JSON.parse(call.scenario) as SpeakingScenario;
  const notebook=await resolveSpeakingNotebook(db,call.learner_id,call.subject_id);
  if (notebook.locale!==scenario.locale) throw new ApiError(409,'Ngôn ngữ của sổ vừa thay đổi.');
  const assessment=speakingAssessment(scenario);
  // Discussion has no listening question; an answer cannot change its participation count.
  const level=assessment==='rescheduling' ? classifySpeakingEvidence(evidence,answer)
    : assessment==='discussion' && answer===null ? classifyDiscussionEvidence(evidence) : 'insufficient';
  const feedback=assessment==='discussion' ? discussionFeedback(evidence)
    : speakingFeedback(scenario.locale,evidence,answer,assessesRescheduling(scenario));
  const completeAssignment=Boolean(complete && call.assignment_id && level!=='insufficient');
  const finishedAt=now.toISOString();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO speaking_history
      (id,learner_id,subject_id,assignment_id,locale,title,level,feedback,finished_at,completed_assignment)
      SELECT c.id,c.learner_id,c.subject_id,c.assignment_id,?,?,?,?,?,CASE WHEN ?=1 AND EXISTS(
        SELECT 1 FROM language_assignments a WHERE a.id=c.assignment_id AND a.skill='speak'
          AND a.learner_id=c.learner_id AND a.subject_id=c.subject_id AND a.completed_at IS NULL
      ) THEN 1 ELSE 0 END
      FROM speaking_calls c JOIN user u ON u.id=c.learner_id
      JOIN subjects s ON s.id=c.subject_id AND s.learner_id=c.learner_id
      WHERE c.id=? AND c.learner_id=? AND c.status='closed' AND u.status='active'
        AND s.status='active' AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore'
        AND (${notebookLanguageSql('s')})=?`)
      .bind(scenario.locale,scenario.title,level,feedback,finishedAt,Number(completeAssignment),call.id,call.learner_id,notebook.targetLanguage),
    db.prepare(`UPDATE language_assignments SET completed_at=?
      WHERE skill='speak' AND completed_at IS NULL AND EXISTS(
        SELECT 1 FROM speaking_history h WHERE h.id=? AND h.learner_id=? AND h.assignment_id=language_assignments.id
          AND h.learner_id=language_assignments.learner_id AND h.subject_id=language_assignments.subject_id
          AND h.completed_assignment=1 AND h.finished_at=?
      )`).bind(finishedAt,call.id,call.learner_id,finishedAt),
  ]);
  const saved=await readSpeakingResult(db,call.learner_id,call.id);
  if (!saved) throw new ApiError(409,'Lượt gọi chưa kết thúc hoặc hồ sơ vừa thay đổi.');
  return saved;
}
