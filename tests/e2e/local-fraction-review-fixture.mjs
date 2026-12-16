import {berlinDay} from '../../lib/daily-policy.ts';
import {addDays,normalizeErrorLabel} from '../../lib/learner-model/rules.ts';

export const childFractionBook='sub_07100000000000000011';
export const childFractionLink='2026-03-19T15:00:00.000Z';
const label='So sánh phân số chỉ theo tử số';
const skill='sk_e2elocalfractions';
const learner='demo-ech';
const quoted=(value)=>"'"+value.replaceAll("'","''")+"'";

export function childFractionFixture() {
  const day=berlinDay();
  const older=addDays(day,-9),later=addDays(day,-6);
  return `
    UPDATE guardians SET created_at=${quoted(childFractionLink)} WHERE guardian_id='demo-admin' AND learner_id='${learner}';
    INSERT INTO subjects(id,learner_id,title,template,status,goal,learning_purpose,source_scope,created_by,created_at,updated_at)
      VALUES('${childFractionBook}','${learner}','Phân số thử','skill','active','Mục tiêu giữ nguyên','knowledge','supplemental','${learner}','t','t');
    INSERT INTO skills(id,subject_id,learner_id,key,name,status,origin,created_at,updated_at)
      VALUES('${skill}','${childFractionBook}','${learner}','fractions','Phân số','active','user','t','t');
    INSERT INTO error_patterns(id,learner_id,subject_id,skill_id,label,label_norm,category,confidence,status,occurrences,days_seen,first_seen_at,last_seen_at)
      VALUES('ep_local_fraction','${learner}','${childFractionBook}','${skill}',${quoted(label)},${quoted(normalizeErrorLabel(label))},
      'application','confirmed','open',2,2,'${older}T15:00:00Z','${later}T15:00:00Z');
    ${[older,later].map((at,index)=>{
      const lesson='les_0710000000000000001'+(index+1);
      const stamp=at+'T15:00:00Z';
      const sub='subm_local_fraction_'+index, attempt='att_local_fraction_'+index, grade='g_local_fraction_'+index;
      return `
        INSERT INTO learning_lessons(id,user_id,subject_id,assigned_date,payload,updated,package_version,slot,completed_at)
          VALUES('${lesson}','${learner}','${childFractionBook}','${at}','{"title":"Bài cũ thử"}','${stamp}','3','extra','${stamp}');
        INSERT INTO lesson_items(lesson_id,item_id,learner_id,subject_id,stage,activity,input_kind,skill_ids,difficulty,auto_gradable,prompt_hash,origin,payload,created_at)
          VALUES('${lesson}','i1','${learner}','${childFractionBook}','independent','apply','short',json_array('${skill}'),2,0,'synthetic-fraction-${index}','plan','{}','${stamp}');
        INSERT INTO submissions(id,learner_id,lesson_id,stage,client_submission_id,request_hash,status,created_at)
          VALUES('${sub}','${learner}','${lesson}','whole-lesson','${lesson}','fixture','graded','${stamp}');
        INSERT INTO attempts(id,submission_id,learner_id,lesson_id,item_id,subject_id,skill_ids,activity,attempt_no,answer,support,context,status,current_grade_id,day,created_at)
          VALUES('${attempt}','${sub}','${learner}','${lesson}','i1','${childFractionBook}',json_array('${skill}'),'apply',1,'FIXTURE',
          'none','lesson','graded','${grade}','${at}','${stamp}');
        INSERT INTO grades(id,attempt_id,grader,result,score,feedback,created_at,errors)
          VALUES('${grade}','${attempt}','auto','incorrect',0,'fixture','${stamp}',${quoted(JSON.stringify([{label,category:'application',skillId:skill}]))});
      `;
    }).join('')}
  `;
}
