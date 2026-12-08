import { notebookLanguageSql } from '../subjects/intent.ts';
import type { z } from 'zod/v4';
import type { speakingScenario } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

type Scenario = z.infer<typeof speakingScenario>;

const speakingAssignmentSql = `FROM language_assignments a
  JOIN subjects s ON s.id=a.subject_id AND s.learner_id=a.learner_id
  WHERE a.learner_id=? AND a.skill='speak' AND (${notebookLanguageSql('s')}) IS NOT NULL`;

export async function readSpeakingAssignment(db: EvidenceDb, learner: string, id: string, day: string) {
  const saved = await db.prepare(`SELECT a.id,a.subject_id AS subjectId,s.title AS subjectTitle,
    a.learning_day AS assignedDay,a.completed_at AS completedAt,a.scenario ${speakingAssignmentSql}
    AND (s.status='active' OR a.completed_at IS NOT NULL) AND a.id=? AND a.learning_day<=?`).bind(learner,id,day).first<{
      id:string; subjectId:string; subjectTitle:string; assignedDay:string; completedAt:string|null; scenario:string;
    }>();
  return saved ? {...saved,scenario:JSON.parse(saved.scenario) as Scenario} : null;
}

export async function readOpenSpeakingAssignments(db: EvidenceDb, learner: string, day: string, subject?: string) {
  const {results=[]} = await db.prepare(`SELECT a.id,a.subject_id AS subjectId,s.title AS subjectTitle,s.weight,
    a.learning_day AS assignedDay,a.est_minutes AS minutes,json_extract(a.scenario,'$.title') AS title
    ${speakingAssignmentSql} AND s.status='active' AND a.completed_at IS NULL AND a.learning_day<=?
    AND (a.learning_day=? OR json_extract(a.scenario,'$.assessmentVersion')=1)
    ${subject ? 'AND s.id=?' : ''}
    ORDER BY a.learning_day,a.id`).bind(learner,day,day,...(subject ? [subject] : [])).all<{
      id:string; subjectId:string; subjectTitle:string; assignedDay:string; minutes:number; title:string; weight:number;
    }>();
  return results;
}
