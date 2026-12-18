ALTER TABLE attempts ADD COLUMN listening_plays INTEGER CHECK(listening_plays IS NULL OR (typeof(listening_plays)='integer' AND listening_plays>=0));
--> statement-breakpoint
ALTER TABLE grades ADD COLUMN listening_revision INTEGER CHECK(listening_revision IS NULL OR listening_revision=1);
--> statement-breakpoint
DROP TRIGGER lesson_engine_seal_validate;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_seal_validate BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id) OR NOT EXISTS (
  SELECT 1 FROM learning_lessons l WHERE l.id=NEW.lesson_id
    AND json_extract(l.payload,'$.engineRevision')=2
    AND (json_type(l.payload,'$.listeningRevision') IS NULL OR json_extract(l.payload,'$.listeningRevision')=1)
    AND (SELECT count(*) FROM lesson_items WHERE lesson_id=l.id)=json_array_length(l.payload,'$.items')
    AND NOT EXISTS (
      SELECT 1 FROM json_each(l.payload,'$.items') expected
      WHERE NOT EXISTS (
        SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.learner_id=l.user_id
          AND i.subject_id=l.subject_id AND i.item_id=json_extract(expected.value,'$.id')
          AND i.payload=json_remove(expected.value,'$.rubric') AND i.input_kind=json_extract(expected.value,'$.input')
          AND i.auto_gradable=(json_type(expected.value,'$.key') IS NOT NULL)
          AND (
            (i.stimulus='text' AND i.audio_hash_f IS NULL AND i.audio_hash_m IS NULL
              AND json_type(expected.value,'$.audio') IS NULL)
            OR (json_extract(l.payload,'$.listeningRevision')=1 AND i.stimulus='audio'
              AND i.audio_hash_f=json_extract(expected.value,'$.audio.hashF')
              AND i.audio_hash_m=json_extract(expected.value,'$.audio.hashM')
              AND i.audio_hash_f<>i.audio_hash_m
            )
          )
          AND EXISTS (
            SELECT 1 FROM json_each(l.payload,'$.stages') stage, json_each(stage.value,'$.itemIds') entry
            WHERE entry.value=i.item_id AND json_extract(stage.value,'$.stage')=i.stage
          )
      )
    )
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_listening_assets BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM learning_lessons l WHERE l.id=NEW.lesson_id AND json_extract(l.payload,'$.listeningRevision')=1)
AND (
  NOT EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=NEW.lesson_id AND i.stimulus='audio')
  OR EXISTS(SELECT 1 FROM lesson_items i
     LEFT JOIN audio_assets f ON f.hash=i.audio_hash_f
     LEFT JOIN audio_assets m ON m.hash=i.audio_hash_m
     WHERE i.lesson_id=NEW.lesson_id AND i.stimulus='audio' AND (
       f.hash IS NULL OR m.hash IS NULL OR length(f.hash)<>64 OR length(m.hash)<>64
       OR f.hash GLOB '*[^0-9a-f]*' OR m.hash GLOB '*[^0-9a-f]*'
       OR f.lang IS NOT json_extract(i.payload,'$.audio.lang') OR m.lang<>f.lang
       OR f.rate IS NOT json_extract(i.payload,'$.audio.rate') OR m.rate<>f.rate
       OR f.r2_key NOT IN ('audio/'||f.hash||'.wav','audio/'||f.hash||'.aac','audio/'||f.hash||'.m4a')
       OR m.r2_key NOT IN ('audio/'||m.hash||'.wav','audio/'||m.hash||'.aac','audio/'||m.hash||'.m4a')
       OR f.bytes<=0 OR m.bytes<=0 OR f.duration_ms<=0 OR m.duration_ms<=0
       OR max(f.duration_ms,m.duration_ms) IS NOT json_extract(i.payload,'$.audio.durationMs')
     ))
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_listening_goal BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM learning_lessons l
  LEFT JOIN ai_jobs j ON j.id=l.origin_job_id
  LEFT JOIN goal_assignments g ON g.lesson_id=l.id AND g.job_id=j.id AND g.learner_id=l.user_id AND g.subject_id=l.subject_id
  WHERE l.id=NEW.lesson_id AND json_extract(l.payload,'$.listeningRevision')=1 AND (
    json_extract(l.payload,'$.gradingMode') IS NOT 'whole-lesson'
    OR (coalesce(j.assignment_protocol,0)<>1 AND NEW.goal_metadata_hash<>'')
    OR (j.assignment_protocol=1 AND (g.metadata_hash IS NOT NEW.goal_metadata_hash OR EXISTS(
      SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.stimulus='audio' AND NOT EXISTS(
        SELECT 1 FROM json_each(g.metadata,'$.steps') step, json_each(step.value,'$.items') placement
        WHERE json_extract(placement.value,'$.id')=i.item_id AND json_extract(placement.value,'$.modality')='listen'
          AND json_extract(placement.value,'$.skill') IN (SELECT value FROM json_each(i.skill_ids))
      )
    )))
  )
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
--> statement-breakpoint
DROP TRIGGER lesson_engine_attempt_update;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_attempt_update BEFORE UPDATE OF id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,retry_of,answer,attachment_ids,support,context,day,created_at,stimulus,tutor_evidence,listening_plays ON attempts
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id IN (OLD.lesson_id,NEW.lesson_id))
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
DROP TRIGGER lesson_engine_attempt_insert;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_attempt_insert BEFORE INSERT ON attempts
WHEN EXISTS(SELECT 1 FROM attempts a JOIN lesson_engine_seals seal ON seal.lesson_id=a.lesson_id
  WHERE a.id=NEW.id OR (a.lesson_id=NEW.lesson_id AND a.item_id=NEW.item_id AND a.attempt_no=NEW.attempt_no))
  OR (EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id)
    AND (NOT EXISTS(SELECT 1 FROM submissions WHERE id=NEW.submission_id AND lesson_id=NEW.lesson_id AND learner_id=NEW.learner_id AND engine_revision=2)
      OR NEW.attachment_ids<>'[]' OR NOT EXISTS(
        SELECT 1 FROM lesson_items i JOIN learning_lessons l ON l.id=i.lesson_id
        WHERE i.lesson_id=NEW.lesson_id AND i.item_id=NEW.item_id AND i.learner_id=NEW.learner_id AND i.subject_id=NEW.subject_id
          AND (CASE WHEN json_extract(l.payload,'$.listeningRevision')=1 AND i.stimulus='audio'
            THEN NEW.listening_plays IS NOT NULL AND (NEW.stimulus='text' OR (
              NEW.listening_plays>0 AND NEW.support IN ('none','hint1')
              AND (NEW.support='hint1' OR NEW.listening_plays<=json_extract(i.payload,'$.audio.maxPlays'))
            ))
            ELSE NEW.stimulus='text' AND NEW.listening_plays IS NULL END)
      )))
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_required'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_listening_grader BEFORE INSERT ON grades
WHEN NEW.listening_revision IS NOT (
  SELECT CASE WHEN NEW.grader='ai' AND json_extract(l.payload,'$.listeningRevision')=1 THEN 1 ELSE NULL END
    FROM attempts a JOIN learning_lessons l ON l.id=a.lesson_id WHERE a.id=NEW.attempt_id
)
OR (NEW.listening_revision=1 AND NOT EXISTS(
  SELECT 1 FROM ai_jobs j, json_each(j.context_snapshot,'$.attempts') entry
  WHERE j.id=NEW.job_id AND json_extract(j.context_snapshot,'$.listeningRevision')=1
    AND json_extract(entry.value,'$.attemptId')=NEW.attempt_id
))
BEGIN SELECT RAISE(ABORT,'lesson_engine_listening_grader_required'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_listening_grade_update BEFORE UPDATE OF listening_revision ON grades
WHEN OLD.listening_revision IS NOT NEW.listening_revision
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_audio_insert BEFORE INSERT ON audio_assets
WHEN EXISTS(SELECT 1 FROM lesson_items i JOIN lesson_engine_seals s ON s.lesson_id=i.lesson_id
  WHERE i.audio_hash_f=NEW.hash OR i.audio_hash_m=NEW.hash)
BEGIN SELECT RAISE(ABORT,'lesson_engine_audio_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_audio_update BEFORE UPDATE ON audio_assets
WHEN EXISTS(SELECT 1 FROM lesson_items i JOIN lesson_engine_seals s ON s.lesson_id=i.lesson_id
  WHERE i.audio_hash_f IN (OLD.hash,NEW.hash) OR i.audio_hash_m IN (OLD.hash,NEW.hash))
BEGIN SELECT RAISE(ABORT,'lesson_engine_audio_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_audio_delete BEFORE DELETE ON audio_assets
WHEN EXISTS(SELECT 1 FROM lesson_items i JOIN lesson_engine_seals s ON s.lesson_id=i.lesson_id
  WHERE i.audio_hash_f=OLD.hash OR i.audio_hash_m=OLD.hash)
BEGIN SELECT RAISE(ABORT,'lesson_engine_audio_frozen'); END;
