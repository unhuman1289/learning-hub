import { languageSubjectEligibleSql } from './language-eligibility.ts';

// The caller aliases the lesson as l. Older whole-lesson packages already rejected partial submissions.
export const wholeLessonSubmissionSql = `SELECT min(s.created_at) FROM submissions s
  WHERE s.lesson_id=l.id AND s.learner_id=l.user_id
    AND (s.stage='whole-lesson' OR (s.stage IS NULL AND json_extract(l.payload,'$.gradingMode')='whole-lesson'))`;

export function primarySnapshotSql(useSubmission: boolean, learner = '?', subject = '?') {
  const filter = useSubmission ? "package_version IN ('2','3')" : 'completed_at IS NULL';
  return `SELECT id FROM learning_lessons WHERE user_id=${learner} AND subject_id=${subject} AND slot='primary'
    AND ${filter} ORDER BY assigned_date DESC,updated DESC,id DESC LIMIT 1`;
}

// The day and cutoff parameters are bound in that order.
export function primaryBlocksDailySql(useSubmission: boolean, day = '?', cutoff = '?') {
  if (!useSubmission) return `(l.assigned_date>=${day} OR coalesce(l.completed_at, '9999')>=${cutoff})`;
  return `l.id=(SELECT p.id FROM learning_lessons p WHERE p.user_id=l.user_id AND p.subject_id=l.subject_id
      AND p.slot='primary' AND p.package_version IN ('2','3') ORDER BY p.assigned_date DESC,p.updated DESC,p.id DESC LIMIT 1)
    AND (l.assigned_date>=${day} OR coalesce((${wholeLessonSubmissionSql}), '9999')>=${cutoff})`;
}

// Custom notebooks no longer have a schedule switch. Legacy notebooks keep their existing policy: they join the
// nightly schedule only where ai_enabled was turned on, then use their completion rule. Bindings: pilot id, day, cutoff.
export const activeDailySubjectSql = `s.status='active' AND s.system_kind IS NOT 'explore' AND u.status='active'
  AND (s.legacy_track IS NULL OR s.ai_enabled=1)`;

const ordinaryPrimaryOpenSql = `NOT EXISTS(
    SELECT 1 FROM learning_lessons l WHERE l.subject_id=s.id AND l.user_id=s.learner_id AND l.package_version IN ('2','3')
    AND CASE WHEN s.legacy_track IS NULL OR s.id=cfg.pilot THEN l.slot='primary' AND (${primaryBlocksDailySql(true,'cfg.day','cfg.cutoff')})
      ELSE l.completed_at IS NULL END)`;

export const dailyGeneralSubjectEligibleSql = `${activeDailySubjectSql} AND s.learning_purpose IS NOT 'language'
  AND EXISTS(SELECT 1 FROM (SELECT ? AS pilot,? AS day,? AS cutoff) cfg WHERE ${ordinaryPrimaryOpenSql})`;

export const dailySubjectEligibleSql = `${activeDailySubjectSql}
  AND EXISTS(SELECT 1 FROM (SELECT ? AS pilot,? AS day,? AS cutoff) cfg WHERE
    CASE WHEN s.learning_purpose='language' THEN (${languageSubjectEligibleSql('s','cfg.day','cfg.cutoff')})
      ELSE ${ordinaryPrimaryOpenSql} END)`;
