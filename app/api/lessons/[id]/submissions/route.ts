import { measureStorage } from '../../../../../db/timing';
import { env } from 'cloudflare:workers';
import { queuePreparedDaily, queueSubmission } from '../../../../../lib/ai-jobs/queue';
import { getHubUser } from '../../../../../lib/auth/session';
import { apiFailure, ApiError } from '../../../../../lib/api-error';
import { lessonTarget, privateHeaders } from '../../../../../lib/lesson-v2/route-helpers';
import { parseSubmission, reconcileLessonSubmission, submitLesson } from '../../../../../lib/evidence/submit';
export const dynamic = 'force-dynamic';
async function lessonState(db: Parameters<typeof reconcileLessonSubmission>[0], learner: string, id: string) {
  const lesson = await db.prepare('SELECT draft_revision,draft,completed_at FROM learning_lessons WHERE id=? AND user_id=?')
    .bind(id, learner).first<{ draft_revision: number; draft: string; completed_at: string | null }>();
  if (!lesson) throw new ApiError(404, 'Không tìm thấy bài.');
  return { draftRevision: lesson.draft_revision, draft: JSON.parse(lesson.draft), completedAt: lesson.completed_at };
}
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
    const submission = await submitLesson(db, learner, id, input, now);
    // The submission is saved; a full AI queue only delays feedback and must not look like a failed save.
    const job = await queueSubmission(db, env, learner, submission.id, now).catch((error) => {
      console.error('Assess job not queued:', error instanceof Error ? error.message : error);
      return null;
    });
    if (input.stage === null && input.itemIds === null)
      await queuePreparedDaily(db, env, learner, id, now).catch(() => console.error('Next daily plan not queued.'));
    return Response.json({ submission: { ...submission, job_status: job?.status ?? submission.job_status }, ...await lessonState(db, learner, id), aiPending: !!job?.id && !['succeeded','cancelled','failed','expired'].includes(String(job.status)), eta: job?.trigger === 'deferred' ? 'tomorrow' : 'soon' }, { headers: { ...privateHeaders, "Server-Timing": timing.header() } });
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
