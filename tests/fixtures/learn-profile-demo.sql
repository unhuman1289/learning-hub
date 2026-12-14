-- Apply only to a freshly seeded local demo database.
UPDATE subjects SET created_by='demo-adult', goal='Tìm hiểu hệ thống.',
  opening_brief='Nội dung gốc lúc mở sổ.'
  WHERE id='sub_77777777777777777777' AND learner_id='demo-adult';
INSERT INTO roadmap_steps(id,learner_id,subject_id,ord,title,objective,skill_ids,band,status,origin,created_at,updated_at)
  SELECT 'rs_learn_profile_demo',learner_id,subject_id,1,'Giải thích một hệ thống','Viết một lời giải thích.',
    json_array(id),1,'planned','user','t','t'
  FROM skills WHERE subject_id='sub_77777777777777777777' AND learner_id='demo-adult' ORDER BY id LIMIT 1;
INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
  VALUES('subm_learn_profile_demo','demo-adult','les_00000000000000000007','learn-profile-demo','demo','graded','t','t');
INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
  SELECT 'att_learn_profile_demo','subm_learn_profile_demo',learner_id,lesson_id,item_id,subject_id,skill_ids,activity,
    1,'Văn bản giả lập đã chấm.','none','lesson','graded','grade_learn_profile_demo','2026-10-13','t'
  FROM lesson_items WHERE lesson_id='les_00000000000000000007' AND item_id='i1';
INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
  VALUES('grade_learn_profile_demo','att_learn_profile_demo','ai','partial',0.5,'Điểm mẫu.','t');
