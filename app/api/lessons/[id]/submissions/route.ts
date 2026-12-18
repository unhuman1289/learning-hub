import { measureStorage } from '../../../../../db/timing';
import { env } from 'cloudflare:workers';
import { berlinDay } from '../../../../../lib/daily-policy';
import { queuePreparedDaily } from '../../../../../lib/ai-jobs/queue';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure, ApiError } from '../../../../../lib/api-error';
import { lessonTarget, privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { parseSubmission, reconcileLessonSubmission, submitLesson } from '../../../../../lib/evidence/submit';
import { postCommitBudget } from '../../../../../lib/evidence/post-commit-budget';
export const dynamic = 'force-dynamic';
export async function POST(req: Request, context: { params: Promise<{ id: string }> }) {
  const timing = measureStorage();
  const db = timing.db;
  const user = await getHubUser(db);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  try {
    const { id } = await context.params;
    const learner = await lessonTarget(db, user, req, id, 'edit_work');
    if (learner instanceof Response) return learner;
    const raw = await req.text();
    if (new TextEncoder().encode(raw).length > 1400000) throw new ApiError(413, 'Yêu cầu nộp quá lớn.');
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new ApiError(400, 'Dữ liệu nộp không phải JSON hợp lệ.');
    }
    const input = parseSubmission(body);
    const now = new Date();
    // Reserve ten statements for middleware and auth outside this timed route.
    const remaining = () => 40 - timing.statementCount();
    const afterSave = postCommitBudget(db, 16, remaining);
    const prepareNextDay = async (createdAt: string) => {
      if (berlinDay(new Date(createdAt)) !== berlinDay(now)) return;
      // Use at most ten statements for preparation and leave eight for skill recovery.
      // The normal daily scheduler covers requests with less room after saving.
      if (remaining() < 18) return;
      await queuePreparedDaily(postCommitBudget(db, 10, remaining), {
        ADAPTIVE_PILOT_SUBJECT_ID: env.ADAPTIVE_PILOT_SUBJECT_ID,
        AI_JOBS_DAILY_CAP: env.AI_JOBS_DAILY_CAP,
        GOAL_ASSIGNMENT_WRITER: env.GOAL_ASSIGNMENT_WRITER,
      }, learner, id, now).catch(() => console.error('Next daily plan not queued.'));
    };
    const { draft, completedAt, ...submission } = await submitLesson(db, learner, id, input, now, afterSave,
      input.stage === null && input.itemIds === null ? prepareNextDay : undefined);
    const { draftRevision, aiPending, assessmentState, eta } = submission;
    return Response.json({ submission, draft, completedAt, draftRevision, aiPending, assessmentState, eta }, { headers: { ...privateHeaders, "Server-Timing": timing.header() } });
  } catch (e) {
    return apiFailure(e, 'Chưa xác nhận nộp bài. Giữ mã lượt nộp và kiểm tra lại.', privateHeaders);
  }
}

// Reconcile an uncertain POST before retrying its immutable client key.
export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const db = measureStorage().db;
  const user = await getHubUser(db);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  try {
    const { id } = await context.params;
    const learner = await lessonTarget(db, user, req, id, 'edit_work');
    if (learner instanceof Response) return learner;
    const key = new URL(req.url).searchParams.get('clientSubmissionId');
    if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(key))
      throw new ApiError(400, 'Mã lượt nộp không hợp lệ.');
    return Response.json(await reconcileLessonSubmission(db, learner, id, key), { headers: privateHeaders });
  } catch (e) { return apiFailure(e, 'Chưa kiểm tra được lượt nộp.', privateHeaders); }
}
