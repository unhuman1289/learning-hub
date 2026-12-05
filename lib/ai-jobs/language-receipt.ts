// The job is aliased as j and the JSON lane as lane.
export const languageArtifactSavedSql = `EXISTS(
  SELECT 1 FROM language_assignments a LEFT JOIN learning_lessons l ON l.id=a.reader_lesson_id
  WHERE a.job_id=j.id AND a.learner_id=j.learner_id AND a.subject_id=j.subject_id
    AND a.learning_day=j.learning_day AND a.slot='primary'
    AND a.id=json_extract(lane.value,'$.assignmentId') AND a.skill=json_extract(lane.value,'$.skill')
    AND a.reader_lesson_id IS json_extract(lane.value,'$.readerLessonId')
    AND ((a.skill='speak' AND a.reader_lesson_id IS NULL
      AND json_extract(a.scenario,'$.locale')=json_extract(j.context_snapshot,'$.languagePlan.speakingLocale')
      AND json_extract(a.scenario,'$.maxSeconds')=300)
    OR (a.skill<>'speak' AND l.origin_job_id=j.id AND l.user_id=j.learner_id AND l.subject_id=j.subject_id
      AND l.assigned_date=j.learning_day AND l.slot='primary' AND l.language_skill=a.skill))
)`;

// Check the full planned set in both directions, including calls with no reader.
export const completeLanguageReceiptSql = `j.language_plan=1
  AND json_extract(j.outcome,'$.languagePlan.subjectId')=j.subject_id
  AND json_extract(j.outcome,'$.languagePlan.learningDay')=j.learning_day
  AND json_array_length(j.outcome,'$.languagePlan.lanes')=4
  AND (SELECT count(DISTINCT json_extract(lane.value,'$.skill'))
    FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.skill') IN ('read','write','listen','speak'))=4
  AND j.status=CASE WHEN EXISTS(
    SELECT 1 FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.status')='saved'
  ) THEN 'succeeded' ELSE 'cancelled' END
  AND NOT EXISTS(
    SELECT 1 FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE CASE json_extract(lane.value,'$.status')
      WHEN 'saved' THEN NOT (${languageArtifactSavedSql})
      WHEN 'not_selected' THEN json_extract(lane.value,'$.assignmentId') IS NOT NULL OR json_extract(lane.value,'$.readerLessonId') IS NOT NULL
      WHEN 'ineligible' THEN json_extract(lane.value,'$.assignmentId') IS NOT NULL OR json_extract(lane.value,'$.readerLessonId') IS NOT NULL
      ELSE 1
    END
  )
  AND (SELECT count(*) FROM language_assignments a WHERE a.job_id=j.id)=(
    SELECT count(*) FROM json_each(j.outcome,'$.languagePlan.lanes') lane WHERE json_extract(lane.value,'$.status')='saved'
  )
  AND (SELECT count(*) FROM learning_lessons l WHERE l.origin_job_id=j.id)=(
    SELECT count(*) FROM json_each(j.outcome,'$.languagePlan.lanes') lane
    WHERE json_extract(lane.value,'$.status')='saved' AND json_extract(lane.value,'$.skill')<>'speak'
  )`;
