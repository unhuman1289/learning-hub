import { storage } from '../../../../db/storage';
import { getHubUser } from '../../../../lib/auth/session';
import { resolveLearner } from '../../../../lib/access';
import { apiFailure } from '../../../../lib/api-error';
import { berlinDay } from '../../../../lib/daily-policy';
import { privateHeaders } from '../../../../lib/lesson-v2/route-helpers';
import { readSpeakingAssignment } from '../../../../lib/lesson-v2/language-assignments';
import { env } from 'cloudflare:workers';
import { assessesRescheduling, speakingAssessment, speakingHints, speakingModeOf, speakingPracticeAid, type SpeakingBlock } from '../../../../lib/speaking/contracts';
import { journeyCallDeferred } from '../../../../lib/lesson-v2/journey';
import { profileSpeakingConfig } from '../../../../lib/speaking/profile-access';
import { canReadProfileSpeaking,latestSpeakingCall,ownerCallState,readySpeakingLocale,speakingStartBlock } from '../../../../lib/speaking/store';

export const dynamic = 'force-dynamic';
const notFound = () => Response.json({ error: 'Không tìm thấy bài Nói.' }, { status: 404, headers: privateHeaders });

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const {id} = await context.params;
    if (!/^la_[0-9a-f]{20}$/.test(id)) return notFound();
    const db = storage();
    const user = await getHubUser(db,req.headers);
    if (!user) return Response.json({ error: 'Cần đăng nhập.' }, { status: 401, headers: privateHeaders });
    const learner = await resolveLearner(db,user,req,'read_work');
    if (learner instanceof Response) return learner;
    const day = berlinDay();
    const saved = await readSpeakingAssignment(db,learner,id,day);
    if (!saved) return notFound();
    const {id:assignmentId,subjectId,subjectTitle,assignedDay,completedAt,scenario} = saved;
    const ready = user.id===learner && user.profileMode && user.role==='learner' && (await readySpeakingLocale(db,env,learner,subjectId))===scenario.locale;
    const owner = !completedAt && user.id===learner && user.profileMode && user.role==='learner' && profileSpeakingConfig(env)
      ? await ownerCallState(db,env,learner,req,subjectId) : null;
    // On the owner pilot, Settings must be done first (consent, and a signed-in browser); the page links there once.
    const blocked:SpeakingBlock|null = completedAt ? {reason:'completed'} : await journeyCallDeferred(db,learner,assignmentId) ? {reason:'deferred'} : owner && !owner.ready ? {reason:'setup'} : !ready ? {reason:'off'} : null;
    // Preflight right before the mic also checks today's cap and an open call, and says which one refused.
    const callBlocked = blocked ?? (new URL(req.url).searchParams.get('preflight')==='1' ? await speakingStartBlock(db,env,learner,day) : null);
    const callAvailable = !callBlocked;
    const latestCall = user.id===learner && user.profileMode && user.role==='learner' && await canReadProfileSpeaking(db,env,learner,req)
      ? await latestSpeakingCall(db,learner,subjectId,assignmentId,day) : null;
    return Response.json({id:assignmentId,subjectId,subjectTitle,assignedDay,completedAt,callAvailable,...(callBlocked && {callBlocked}),
      ...(owner && {owner}),...(latestCall && {latestCall}),assessmentAvailable:assessesRescheduling(scenario),
      completable:!!speakingAssessment(scenario),mode:speakingModeOf(scenario),scenario:{
      locale:scenario.locale,title:scenario.title,situation:scenario.situation,learnerRole:scenario.learnerRole,
      partnerRole:scenario.partnerRole,goal:scenario.goal,maxSeconds:scenario.maxSeconds,hints:speakingHints(scenario),aid:speakingPracticeAid(scenario),
    }}, {headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa mở được bài Nói.',privateHeaders);
  }
}
