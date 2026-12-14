import {getHubUser} from '../../../../../lib/auth/session';
import {storage} from '../../../../../db/storage';
import {apiFailure} from '../../../../../lib/api-error';
import {readLessonSubmissions} from '../../../../../lib/evidence/submit';
import {readLessonV2} from '../../../../../lib/lesson-v2/store';
import {lessonTarget,privateHeaders} from '../../../../../lib/lesson-v2/route-helpers';
import {assessmentJoins,attemptAssessmentSql,type AssessmentState} from '../../../../../lib/ai-jobs/assessment-status';
export const dynamic='force-dynamic';
export async function GET(req:Request,context:{params:Promise<{id:string}>}){
 const user=await getHubUser();if(!user)return Response.json({error:'Sign in required'},{status:401,headers:privateHeaders});
 try{const {id}=await context.params,db=storage(),learner=await lessonTarget(db,user,req,id,'read_work');if(learner instanceof Response)return learner;
 const query = new URL(req.url).searchParams;
 const watch = query.get('watch');
 if (watch !== null) {
   const attempts = watch.split(',').filter(Boolean);
   const rechecks = (query.get('rechecks') ?? '').split(',').filter(Boolean);
   const seen = query.get('states')?.split(',') ?? null;
   if (attempts.length > 25 || rechecks.length > 25 || [...attempts, ...rechecks].some(value => !/^att_[a-f0-9]{20}$/.test(value))
     || (seen && (seen.length !== attempts.length || seen.some(state => !['handoff','grading','incomplete','ready'].includes(state)))))
     return Response.json({ error: 'Lượt chấm không hợp lệ.' }, { status: 400, headers: privateHeaders });
   const {results=[]} = await db.prepare(`SELECT a.id,${attemptAssessmentSql('a')} AS state,
     CASE WHEN a.id IN (SELECT value FROM json_each(?1)) THEN
       coalesce((SELECT d.status FROM disputes d WHERE d.attempt_id=a.id ORDER BY d.created_at DESC LIMIT 1),'') <> 'rechecking'
     END AS rechecked
     FROM json_each(?2) keys CROSS JOIN attempts a ON a.id=keys.value
     JOIN submissions s ON s.id=a.submission_id ${assessmentJoins('s','a.subject_id')}
     WHERE a.lesson_id=?3 AND a.learner_id=?4
     ORDER BY CAST(keys.key AS INTEGER)`).bind(JSON.stringify(rechecks),JSON.stringify(attempts),id,learner)
     .all<{id:string;state:AssessmentState;rechecked:number|null}>();
   const prior = new Map(attempts.map((id, index) => [id, seen?.[index]]));
   const changed = results.some(row => row.rechecked !== null ? row.rechecked === 1
     : seen ? row.state !== prior.get(row.id) : row.state === 'ready' || row.state === 'incomplete');
   return Response.json({ changed, states: Object.fromEntries(results.map(row => [row.id,row.state])) }, { headers: privateHeaders });
 }
 const lesson=await readLessonV2(db,learner,id);
 return Response.json({submissions:await readLessonSubmissions(db,learner,id),lesson:{items:lesson.items,stages:lesson.stages,tutorLocked:lesson.tutorLocked}},{headers:privateHeaders});
 }catch(e){return apiFailure(e,'Chưa tải được lời phê đã lưu.',privateHeaders);}
}
