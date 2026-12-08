import type { z } from 'zod/v4';
import type { speakingScenario } from '../contracts/language-plan.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

import { unlinkedSpeakingSql } from './journey.ts';

type Scenario = z.infer<typeof speakingScenario>;

const speakingAssignmentSql = `FROM language_assignments a
  JOIN subjects s ON s.id=a.subject_id AND s.learner_id=a.learner_id
  WHERE a.learner_id=? AND a.skill='speak'`;

export async function readSpeakingAssignment(db: EvidenceDb, learner: string, id: string, day: string) {
  const saved = await db.prepare(`SELECT a.id,a.subject_id AS subjectId,s.title AS subjectTitle,
    a.learning_day AS assignedDay,a.completed_at AS completedAt,a.scenario ${speakingAssignmentSql}
    AND a.id=? AND a.learning_day<=?`).bind(learner,id,day).first<{
      id:string; subjectId:string; subjectTitle:string; assignedDay:string; completedAt:string|null; scenario:string;
    }>();
  return saved ? {...saved,scenario:JSON.parse(saved.scenario) as Scenario} : null;
}

export async function readOpenSpeakingAssignments(db: EvidenceDb, learner: string, day: string, subject?: string) {
  const {results=[]} = await db.prepare(`SELECT a.id,a.subject_id AS subjectId,s.title AS subjectTitle,s.weight,
    a.learning_day AS assignedDay,a.est_minutes AS minutes,json_extract(a.scenario,'$.title') AS title,
    json_extract(a.scenario,'$.locale') AS locale
    ${speakingAssignmentSql} AND s.status='active' AND a.completed_at IS NULL AND a.learning_day<=?
    AND ${unlinkedSpeakingSql} AND (a.learning_day=? OR json_extract(a.scenario,'$.assessmentVersion')=1)
    ${subject ? 'AND s.id=?' : ''}
    ORDER BY a.learning_day,a.id`).bind(learner,day,day,...(subject ? [subject] : [])).all<{
      id:string; subjectId:string; subjectTitle:string; assignedDay:string; minutes:number; title:string; weight:number; locale:string;
    }>();
  return results;
}
