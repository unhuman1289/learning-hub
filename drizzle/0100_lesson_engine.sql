ALTER TABLE submissions ADD COLUMN engine_revision INTEGER NOT NULL DEFAULT 1 CHECK(engine_revision IN (1,2));
--> statement-breakpoint
ALTER TABLE grades ADD COLUMN engine_revision INTEGER NOT NULL DEFAULT 1 CHECK(engine_revision IN (1,2));
--> statement-breakpoint
CREATE TABLE lesson_engine_seals (
  lesson_id TEXT PRIMARY KEY NOT NULL REFERENCES learning_lessons(id) ON DELETE CASCADE,
  goal_metadata_hash TEXT NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER lesson_engine_seal_validate BEFORE INSERT ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id) OR NOT EXISTS (
  SELECT 1 FROM learning_lessons l WHERE l.id=NEW.lesson_id
    AND json_extract(l.payload,'$.engineRevision')=2
    AND (SELECT count(*) FROM lesson_items WHERE lesson_id=l.id)=json_array_length(l.payload,'$.items')
    AND NOT EXISTS (
      SELECT 1 FROM json_each(l.payload,'$.items') expected
      WHERE NOT EXISTS (
        SELECT 1 FROM lesson_items i WHERE i.lesson_id=l.id AND i.learner_id=l.user_id
          AND i.subject_id=l.subject_id AND i.item_id=json_extract(expected.value,'$.id')
          AND i.payload=json_remove(expected.value,'$.rubric') AND i.input_kind=json_extract(expected.value,'$.input')
          AND i.auto_gradable=(json_type(expected.value,'$.key') IS NOT NULL)
          AND i.stimulus='text' AND i.audio_hash_f IS NULL AND i.audio_hash_m IS NULL
          AND EXISTS (
            SELECT 1 FROM json_each(l.payload,'$.stages') stage, json_each(stage.value,'$.itemIds') entry
            WHERE entry.value=i.item_id AND json_extract(stage.value,'$.stage')=i.stage
          )
      )
    )
)
BEGIN SELECT RAISE(ABORT,'lesson_engine_seal_invalid'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_update BEFORE UPDATE OF id,user_id,subject_id,payload,package_version,template,kind,slot,track,assigned_date,origin_job_id,roadmap_step_id,step_role,reason,reason_refs,est_minutes,language_skill ON learning_lessons
WHEN json_extract(OLD.payload,'$.engineRevision')=2 OR json_extract(NEW.payload,'$.engineRevision')=2
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_replace BEFORE INSERT ON learning_lessons
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_item_insert BEFORE INSERT ON lesson_items
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_item_update BEFORE UPDATE OF lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,stimulus,audio_hash_f,audio_hash_m ON lesson_items
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id IN (OLD.lesson_id,NEW.lesson_id))
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_item_delete BEFORE DELETE ON lesson_items
WHEN EXISTS(SELECT 1 FROM learning_lessons l JOIN lesson_engine_seals seal ON seal.lesson_id=l.id WHERE l.id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_seal_update BEFORE UPDATE ON lesson_engine_seals
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_seal_delete BEFORE DELETE ON lesson_engine_seals
WHEN EXISTS(SELECT 1 FROM learning_lessons WHERE id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_goal_insert BEFORE INSERT ON goal_assignments
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals seal WHERE seal.lesson_id=NEW.lesson_id
  AND (seal.goal_metadata_hash<>NEW.metadata_hash OR EXISTS(SELECT 1 FROM goal_assignments WHERE lesson_id=NEW.lesson_id)))
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_goal_update BEFORE UPDATE ON goal_assignments
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id IN (OLD.lesson_id,NEW.lesson_id))
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_goal_delete BEFORE DELETE ON goal_assignments
WHEN EXISTS(SELECT 1 FROM learning_lessons l JOIN lesson_engine_seals seal ON seal.lesson_id=l.id WHERE l.id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_frozen'); END;
--> statement-breakpoint
-- Pin old writers at the DB boundary even when a previous deploy still handles a request.
CREATE TRIGGER lesson_engine_submission BEFORE INSERT ON submissions
WHEN NEW.engine_revision IS NOT coalesce((SELECT json_extract(payload,'$.engineRevision') FROM learning_lessons WHERE id=NEW.lesson_id),1)
  OR EXISTS(SELECT 1 FROM submissions WHERE engine_revision=2 AND id=NEW.id)
  OR (NEW.engine_revision=2 AND NOT EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id))
BEGIN SELECT RAISE(ABORT,'lesson_engine_writer_required'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_submission_update BEFORE UPDATE OF engine_revision,id,learner_id,lesson_id,stage,client_submission_id,request_hash,created_at ON submissions
WHEN OLD.engine_revision=2 OR NEW.engine_revision=2
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_attempt_update BEFORE UPDATE OF id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,retry_of,answer,attachment_ids,support,context,day,created_at,stimulus,tutor_evidence ON attempts
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id IN (OLD.lesson_id,NEW.lesson_id))
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_attempt_insert BEFORE INSERT ON attempts
WHEN EXISTS(SELECT 1 FROM attempts a JOIN lesson_engine_seals seal ON seal.lesson_id=a.lesson_id
  WHERE a.id=NEW.id OR (a.lesson_id=NEW.lesson_id AND a.item_id=NEW.item_id AND a.attempt_no=NEW.attempt_no))
  OR (EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=NEW.lesson_id)
    AND (NOT EXISTS(SELECT 1 FROM submissions WHERE id=NEW.submission_id AND lesson_id=NEW.lesson_id AND learner_id=NEW.learner_id AND engine_revision=2)
      OR NEW.attachment_ids<>'[]' OR NEW.stimulus<>'text'))
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_required'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_grade BEFORE INSERT ON grades
WHEN EXISTS(SELECT 1 FROM grades WHERE id=NEW.id AND engine_revision=2)
  OR NEW.engine_revision IS NOT coalesce(
    (SELECT s.engine_revision FROM attempts a JOIN submissions s ON s.id=a.submission_id WHERE a.id=NEW.attempt_id),1)
BEGIN SELECT RAISE(ABORT,'lesson_engine_grader_required'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_grade_supersede BEFORE UPDATE OF superseded_by ON grades
WHEN OLD.engine_revision=2 AND (OLD.superseded_by IS NOT NULL OR NOT EXISTS(
  SELECT 1 FROM grades replacement WHERE replacement.id=NEW.superseded_by AND replacement.id<>OLD.id
    AND replacement.attempt_id=OLD.attempt_id AND replacement.engine_revision=2))
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_grade_update BEFORE UPDATE OF engine_revision,id,attempt_id,grader,job_id,result,score,rubric_scores,feedback,correction,errors,created_at ON grades
WHEN OLD.engine_revision=2 OR NEW.engine_revision=2
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;

--> statement-breakpoint
-- A deletion of managed evidence must remove its owning lesson in the same
-- transaction. The impossible deferred reference prevents a partial commit.
CREATE TABLE lesson_engine_delete_fence (
  lesson_id TEXT PRIMARY KEY NOT NULL CHECK(lesson_id<>'')
    REFERENCES learning_lessons(id) ON DELETE CASCADE,
  pending TEXT NOT NULL DEFAULT '' CHECK(pending='')
    REFERENCES lesson_engine_delete_fence(lesson_id) DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
CREATE TRIGGER lesson_engine_delete_fence_update BEFORE UPDATE ON lesson_engine_delete_fence
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_delete_fence_delete BEFORE DELETE ON lesson_engine_delete_fence
WHEN EXISTS(SELECT 1 FROM learning_lessons WHERE id=OLD.lesson_id)
BEGIN SELECT RAISE(ABORT,'lesson_engine_basis_frozen'); END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_grade_delete BEFORE DELETE ON grades
WHEN OLD.engine_revision=2
BEGIN
  INSERT OR IGNORE INTO lesson_engine_delete_fence(lesson_id)
    SELECT lesson_id FROM attempts WHERE id=OLD.attempt_id;
END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_attempt_delete BEFORE DELETE ON attempts
WHEN EXISTS(SELECT 1 FROM lesson_engine_seals WHERE lesson_id=OLD.lesson_id)
BEGIN
  INSERT OR IGNORE INTO lesson_engine_delete_fence(lesson_id) VALUES(OLD.lesson_id);
END;
--> statement-breakpoint
CREATE TRIGGER lesson_engine_submission_delete BEFORE DELETE ON submissions
WHEN OLD.engine_revision=2
BEGIN
  INSERT OR IGNORE INTO lesson_engine_delete_fence(lesson_id) VALUES(OLD.lesson_id);
END;
