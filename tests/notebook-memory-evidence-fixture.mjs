/** Synthetic examples only, shared by Node SQLite and the disposable Workerd fixture database. */
export function memoryEvidenceFixture({learner,book,days,completed=false}) {
  if (![learner,book,...days].every(a=>/^[a-zA-Z0-9_-]+$/.test(a))) throw Error('Expected conservative synthetic fixture IDs.');
  return days.flatMap((day,n) => {
    const id=String(70000000000000000000n + BigInt(n)), l='les_'+id, sub='memory_sub_'+n, a='memory_a_'+n, g='memory_grade_'+n;
    const time=day+'T12:00:00Z';
    return [
      `INSERT INTO learning_lessons(id,user_id,subject_id,payload,assigned_date,updated,slot,kind,package_version,completed_at)
        VALUES('${l}','${learner}','${book}','{}','${day}','${time}','extra','review','3',${completed ? `'${time}'` : 'NULL'});`,
      `INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
        VALUES('${l}','i1','${learner}','${book}','independent','recall','short','[]',1,1,'seed','plan','{}','${time}');`,
      `INSERT INTO submissions(id,learner_id,lesson_id,client_submission_id,request_hash,status,created_at,graded_at)
        VALUES('${sub}','${learner}','${l}','${sub}','fixture','graded','${time}','${time}');`,
      `INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at,tutor_evidence)
        VALUES('${a}','${sub}','${learner}','${l}','i1','${book}','[]','recall',1,'synthetic raw answer','none','lesson','graded','${g}','${day}','${time}','none');`,
      `INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at)
        VALUES('${g}','${a}','ai','${n<4?'correct':n===4?'partial':'incorrect'}',1,'synthetic rubric text','${time}');`,
    ];
  }).join('\n');
}
