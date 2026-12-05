import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { resolveLearner } from '../../../../lib/access';
import { apiFailure } from '../../../../lib/api-error';
import { berlinDay } from '../../../../lib/daily-policy';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { readSpeakingAssignment } from '../../../../lib/lesson-v2/language-assignments';
import { env } from 'cloudflare:workers';
import { assessesRescheduling } from '../../../../lib/speaking/contracts';
import { resolveSpeakingNotebook, speakingReady } from '../../../../lib/speaking/store';

export const dynamic = 'force-dynamic';
const notFound = () => Response.json({ error: 'Không tìm thấy bài Nói.' }, { status: 404, headers: privateHeaders });

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const {id} = await context.params;
    if (!/^la_[0-9a-f]{20}$/.test(id)) return notFound();
    const db = storage();
    const user = await getHubUser(db);
    if (!user) return Response.json({ error: 'Cần đăng nhập.' }, { status: 401, headers: privateHeaders });
    const learner = await resolveLearner(db,user,req,'read_work');
    if (learner instanceof Response) return learner;
    const saved = await readSpeakingAssignment(db,learner,id,berlinDay());
    if (!saved) return notFound();
    const {id:assignmentId,subjectId,subjectTitle,assignedDay,completedAt,scenario} = saved;
    const callAvailable = !completedAt && user.id===learner && speakingReady(env,user.profileMode) &&
      !!await resolveSpeakingNotebook(db,learner,subjectId).catch(()=>null);
    return Response.json({id:assignmentId,subjectId,subjectTitle,assignedDay,completedAt,callAvailable,assessmentAvailable:assessesRescheduling(scenario),pinRequired:!!user.profileMode,scenario:{
      locale:scenario.locale,title:scenario.title,situation:scenario.situation,learnerRole:scenario.learnerRole,
      partnerRole:scenario.partnerRole,goal:scenario.goal,maxSeconds:scenario.maxSeconds,
    }}, {headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được bài Nói.',privateHeaders);
  }
}
