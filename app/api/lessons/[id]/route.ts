import { readStudyDay } from '../../../../lib/study-day';
import { getHubUser } from '../../../../lib/auth/session';
import { measureStorage } from '../../../../db/timing';
import { requireExpectedViewer } from '../../../../lib/access';
import { apiFailure } from '../../../../lib/api-error';
import {readLessonSubmissions, readSubmission} from '../../../../lib/evidence/submit';
import { readLessonV2 } from '../../../../lib/lesson-v2/store';
import { readSettings, showsHint } from '../../../../lib/learners/settings';
import { lessonTarget, privateHeaders } from '../../../../lib/lesson-v2/route-helpers';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };

/** A v2 lesson for its learner, or for a guardian or admin with ?learner= (read-only). */
export async function GET(req: Request, context: Context) {
  const timing = measureStorage();
  const db = timing.db;
  const user = await getHubUser(db);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  const mismatch = requireExpectedViewer(req, user);
  if (mismatch) return mismatch;
  try {
    const { id } = await context.params;
    const learnerId = await lessonTarget(db, user, req, id, 'read_work');
    if (learnerId instanceof Response) return learnerId;
    if (new URL(req.url).searchParams.get('view') === 'reader') {
      const own = user.id === learnerId;
      const [lesson, submissions, study, settings] = await Promise.all([
        readLessonV2(db, learnerId, id, undefined, true),
        readLessonSubmissions(db, learnerId, id),
        readStudyDay(db, user.id),
        own ? readSettings(db, learnerId) : null,
      ]);
      return Response.json({ lesson, submissions, study,
        displayName: settings?.displayName ?? "", pageEdgeHint: !!settings && showsHint(settings, 'pageEdge') }, { headers: { ...privateHeaders, "Server-Timing": timing.header(), "X-LH-Profile": user.id } });
    }
    const lesson=await readLessonV2(db,learnerId,id,undefined,true);
    const latest=await db.prepare('SELECT id FROM submissions WHERE lesson_id=? AND learner_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').bind(id,learnerId).first<{id:string}>();
    return Response.json({lesson:{...lesson,lastSubmission:latest?await readSubmission(db,learnerId,latest.id):null}},{headers:{...privateHeaders, "Server-Timing": timing.header()}});
  } catch (error) {
    return apiFailure(error, 'Chưa mở được bài.', privateHeaders);
  }
}
