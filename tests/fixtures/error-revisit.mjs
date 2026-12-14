export const appointmentError = 'Hủy hẹn mà không đề xuất giờ thay thế';

export function seedErrorEvidence(db, {learner,subject,skill,lessonId,itemId,day,label=appointmentError,category='application'}) {
  const stamp = day+'T15:00:00Z';
  db.sqlite.prepare('UPDATE learning_lessons SET completed_at=? WHERE id=?').run(stamp,lessonId);
  db.sqlite.prepare(`INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
    VALUES(?,?,?,'whole-lesson',?,'h','graded',?)`).run('sub:'+lessonId,learner,lessonId,lessonId,stamp);
  db.sqlite.prepare(`INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
    VALUES(?,?,?,?,?,?,json_array(?),'apply',1,'SYNTHETIC_ANSWER_DO_NOT_SEND','none','lesson','graded',?,?,?)`)
    .run('try:'+lessonId,'sub:'+lessonId,learner,lessonId,itemId,subject,skill,'grade:'+lessonId,day,stamp);
  db.sqlite.prepare(`INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at,errors)
    VALUES(?,?,'ai','incorrect',0,'fixture',?,?)`).run('grade:'+lessonId,'try:'+lessonId,stamp,JSON.stringify([{label,category,skillId:skill}]));
}
