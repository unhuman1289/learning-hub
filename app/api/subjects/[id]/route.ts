import { readNotebookBook } from '../../../../lib/lesson-v2/notebook-book';
import { readNotebookLessons } from '../../../../lib/lesson-v2/notebook-list';
import { listRequests } from '../../../../lib/requests/service';
import {readRoadmapProgress} from '../../../../lib/roadmap/report';
import { measureStorage } from '../../../../db/timing';
import { env } from 'cloudflare:workers';
import { readNotebookOverview } from '../../../../lib/learner-model/overview';
import { readNotebookReport } from '../../../../lib/notebook-report';
import { todayForNotebook } from '../../../../lib/today';
import { berlinDay } from '../../../../lib/daily-policy';
import { addDays } from '../../../../lib/learner-model/rules';
import {readSubjectSkills,readSubjectEffort} from '../../../../lib/learner-model/recompute';
import {learnerFacts} from '../../../../lib/access';
import { getHubUser } from '../../../../lib/auth/session';
import { storage } from '../../../../db/storage';
import { apiFailure } from '../../../../lib/api-error';
import { resolveLearner } from '../../../../lib/access';
import { parseSubjectPatch } from '../../../../lib/subjects/policy';
import { usesAdaptivePlan } from '../../../../lib/subjects/sql';
import { getSubject, subjectWithRoadmap, updateSubject } from '../../../../lib/subjects/service';
import { resolveSpeakingNotebook, speakingQuota } from '../../../../lib/speaking/store';

export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
type Context = { params: Promise<{ id: string }> };
const SUBJECT_ID = /^sub_[0-9a-f]{20}$/;

export async function GET(req: Request, context: Context) {
  const timing = measureStorage();
  const db = timing.db;
  const user = await getHubUser(db);
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers });
  try {
    const { id } = await context.params;
    if (!SUBJECT_ID.test(id)) return Response.json({ error: 'Not found' }, { status: 404, headers });
    let factsPromise: ReturnType<typeof learnerFacts> | undefined;
    const readFacts = (id: string) => factsPromise ??= id === user.id && user.learnerRole
      ? Promise.resolve({ learnerRole: user.learnerRole, viewerIsGuardian: false })
      : learnerFacts(db, user, id);
    const view = new URL(req.url).searchParams.get('view');
    const learnerId = await resolveLearner(db, user, req, view === 'book' ? 'read_work' : 'read_progress', readFacts);
    if (learnerId instanceof Response) return learnerId;
    const [{subject,steps},facts]=await Promise.all([subjectWithRoadmap(db,learnerId,id),readFacts(learnerId)]);
    const progress=await readRoadmapProgress(db,learnerId,id,steps);
    const includeSuspected = user.id !== learnerId || facts.learnerRole !== 'child';
    if (view === 'overview' || view === 'book') {
      const now = new Date();
      const reading = readNotebookOverview(db, learnerId, id, subject.legacyTrack, now, includeSuspected);
      const [overview, report] = await Promise.all([
        reading, readNotebookReport(db, learnerId, id, reading, now, facts.learnerRole, subject.roadmap),
      ]);
      const summary = { ...overview, report: { ...report, progress }, progress };
      if (view === 'book') {
        const [book, history, requests, today, speaking] = await Promise.all([
          readNotebookBook(db, learnerId, id, { status: subject.status, legacy_track: subject.legacyTrack, setup_protocol: subject.setupProtocol }, 'open', 0, env.ADAPTIVE_PILOT_SUBJECT_ID),
          readNotebookLessons(db, learnerId, id, true, 0),
          user.id === learnerId && subject.status === 'active' ? listRequests(db, learnerId, id) : [],
          subject.status === 'active' ? todayForNotebook(db, learnerId, id, now) : [],
          user.id===learnerId && subject.learningPurpose==='language' && env.SPEAKING_ROOM && speakingQuota(env)
            ? resolveSpeakingNotebook(db,learnerId,id).catch(()=>null) : null,
        ]);
        return Response.json({ subject, child: facts.learnerRole === 'child', overview: summary, book:{...book,speakingAvailable:!!speaking}, history, requests, today },
          { headers: { ...headers, "Server-Timing": timing.header() } });
      }
      return Response.json(summary, { headers: { ...headers, "Server-Timing": timing.header() } });
    }
    const details = await readSubjectSkills(db, learnerId, id);
    if (!includeSuspected) details.errors = details.errors.filter(e => e.confidence === 'confirmed');
    const day = berlinDay();
    const { results: study = [] } = await db.prepare(
      "SELECT day,sum(seconds)/60.0 AS minutes FROM study_time WHERE user_id=? AND day BETWEEN ? AND ? AND track IN (?,coalesce((SELECT legacy_track FROM subjects WHERE id=? AND learner_id=?),'')) GROUP BY day",
    ).bind(learnerId,addDays(day,-13),day,id,id,learnerId).all<{ day: string; minutes: number }>();
    const adaptive = usesAdaptivePlan(id, subject.legacyTrack, env.ADAPTIVE_PILOT_SUBJECT_ID);
    const activity = adaptive ? (await db.prepare(
      "SELECT DISTINCT a.day,a.lesson_id AS id,json_extract(l.payload,'$.title') AS title FROM attempts a JOIN learning_lessons l ON l.id=a.lesson_id WHERE a.learner_id=? AND a.subject_id=? AND a.day BETWEEN ? AND ? ORDER BY a.day,a.lesson_id LIMIT 150",
    ).bind(learnerId,id,addDays(day,-13),day).all<{ day: string; id: string; title: string }>()).results ?? [] : [];
    const timeline = Array.from({length:14},(_,index) => {
      const date = addDays(day,index-13);
      return { day: date, minutes: study.find(row => row.day === date)?.minutes ?? 0, lessons: activity.filter(row => row.day === date) };
    });
    return Response.json({ timeline, subject, progress, ...details, effort:await readSubjectEffort(db,learnerId,id) }, { headers: { ...headers, "Server-Timing": timing.header() } });
  } catch (error) {
    return apiFailure(error, 'Chưa tải được sổ.', headers);
  }
}

export async function PATCH(req: Request, context: Context) {
  const user = await getHubUser();
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers });
  if (req.headers.get('origin') !== new URL(req.url).origin) return Response.json({ error: 'Origin rejected' }, { status: 403, headers });
  try {
    const { id } = await context.params;
    if (!SUBJECT_ID.test(id)) return Response.json({ error: 'Not found' }, { status: 404, headers });
    const db = storage();
    const patch = parseSubjectPatch(await req.json());
    // Deleting a notebook is open to the learner (a child included); every other change stays with a guardian.
    const deleting = patch.status === 'archived' && Object.keys(patch).every(key => ['revision', 'status', 'aiEnabled'].includes(key));
    if (deleting && patch.aiEnabled !== undefined) patch.aiEnabled = false;
    const learnerId = await resolveLearner(db, user, req, deleting ? 'manage_notebooks' : 'edit_goals');
    if (learnerId instanceof Response) return learnerId;
    if (patch.limits) {
      const subject = await getSubject(db, learnerId, id);
      const previous = JSON.parse(subject.limits).itemKinds;
      patch.limits.itemKinds ??= previous;
      if (JSON.stringify(patch.limits.itemKinds) !== JSON.stringify(previous) && user.role !== 'admin')
        return Response.json({ error: 'Chỉ quản trị viên có thể đổi dạng câu.' }, { status: 403, headers });
    }
    return Response.json({ subject: await updateSubject(db, learnerId, id, patch) }, { headers });
  } catch (error) {
    return apiFailure(error, 'Chưa lưu được thay đổi của sổ.', headers);
  }
}
