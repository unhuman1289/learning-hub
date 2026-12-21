import { readTransferPilotStatus, transferPersonalActor, transferPilotPin } from '../../../../lib/ai-jobs/transfer-consent';
import { readWeeklyAiReferences, weeklyAiPilotNotebook, weeklyAiReferencesEnabled } from '../../../../lib/knowledge/weekly-ai-references';
import { notebookKnowledgeCoverage } from '../../../../lib/knowledge/service';
import {localFractionGrant} from '../../../../lib/lesson-v2/local-fraction-grant';
import { dueLocalFractionReview, localFractionPin } from '../../../../lib/lesson-v2/local-fraction-review';
import { readNotebookBook } from '../../../../lib/lesson-v2/notebook-book';
import { readLanguageDayPlan } from '../../../../lib/ai-jobs/language-receipt';
import { dailyNotebookRequestEligible, goalRequestEligible, readAssignmentDayPlan, usesGoalDailyRequest } from '../../../../lib/ai-jobs/request-daily-plan';
import { readArchiveRevision } from '../../../../lib/lesson-v2/notebook-list';
import { listRequests } from '../../../../lib/requests/service';
import {readRoadmapProgress} from '../../../../lib/roadmap/report';
import { measureStorage } from '../../../../db/timing';
import { env } from 'cloudflare:workers';
import { readNotebookOverview } from '../../../../lib/learner-model/overview';
import { readNotebookReport } from '../../../../lib/notebook-report';
import { readAssignmentSummaries } from '../../../../lib/lesson-v2/assignment-summary';
import { legacyGermanWithoutIntent } from '../../../../lib/subjects/intent';
import { todayForNotebook } from '../../../../lib/today';
import { berlinDay, nextBerlinCutoff } from '../../../../lib/daily-policy';
import { addDays } from '../../../../lib/learner-model/rules';
import {readSubjectSkills,readSubjectEffort} from '../../../../lib/learner-model/recompute';
import { getHubUser } from '../../../../lib/auth/session';
import { storage } from '../../../../db/storage';
import { apiFailure } from '../../../../lib/api-error';
import { requireExpectedViewer, resolveLearner } from '../../../../lib/access';
import { parseSubjectPatch } from '../../../../lib/subjects/policy';
import { usesAdaptivePlan } from '../../../../lib/subjects/sql';
import { getSubject, subjectWithRoadmap, privateSubjectView, updateSubject } from '../../../../lib/subjects/service';
import { profileCandidate, profileSpeakingConfig } from '../../../../lib/speaking/profile-access';
import { readySpeakingLocale, resolveSpeakingNotebook } from '../../../../lib/speaking/store';

import { canonicalProfileAccess } from '../../../../lib/subjects/canonical-profile-access';
import { readSharedProfileProgress } from '../../../../lib/subjects/shared-profile-progress';
import { showOwnerProfile } from '../../../../lib/subjects/learn-profile-choice';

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
    const query = new URL(req.url).searchParams;
    const view = query.get('view');
    if(view==='profile-progress'){
      const data=await readSharedProfileProgress(db,user,req,id,env.HOUSEHOLD_LEGACY_PROFILE_IDS,undefined,
        async()=>!!await canonicalProfileAccess(db,env,req,user,user.id),env.NOTEBOOK_SHARED_PROFILE_SNAPSHOT==='1');
      return Response.json(data.status===200?{recent:data.recent}:{error:data.status===403?'Hồ sơ đang dùng đã thay đổi.':'Not found'},
        {status:data.status,headers:{...headers,'X-LH-Profile':user.id}});
    }
    const learnerId = await resolveLearner(db, user, req, view === 'book' ? 'read_work' : 'read_progress');
    if (learnerId instanceof Response) return learnerId;
    if (view === 'book') {
      const mismatch = requireExpectedViewer(req, user);
      if (mismatch) return mismatch;
      const row = await getSubject(db, learnerId, id);
      const subject = await privateSubjectView(db,row,await canonicalProfileAccess(db,env,req,user,learnerId));
      subject.learnProfile = await showOwnerProfile(db, env, req, user, row) || undefined;
      const now = new Date();
      const day = berlinDay(now);
      const language = subject.learningPurpose === 'language' ||
        legacyGermanWithoutIntent({ learning_purpose: subject.learningPurpose, legacy_track: subject.legacyTrack });
      const active = subject.status === 'active';
      const goalWriter = await usesGoalDailyRequest(db,env,learnerId,id,day);
      const speaking = (user.id === learnerId || active && language)
        ? resolveSpeakingNotebook(db, learnerId, id, { includePaused: true }).catch(() => null) : Promise.resolve(null);
      const ownSpeaking = user.id===learnerId && user.profileMode && user.role==='learner';
      const callLocale = active && ownSpeaking ? readySpeakingLocale(db, env, learnerId, id).catch(() => null) : Promise.resolve(null);
      const [book, requests, today, speakingNotebook, speakingLocale, counts, scope, languagePlan, archiveRevision, assignmentPlan, knowledgeCoverage, weeklyAiReferences] = await Promise.all([
        readNotebookBook(db, learnerId, id, row, 'open', 0, env.ADAPTIVE_PILOT_SUBJECT_ID),
        user.id === learnerId && active ? listRequests(db, learnerId, id) : [],
        active ? todayForNotebook(db, learnerId, id, now, callLocale) : [],
        speaking, callLocale,
        active ? readAssignmentSummaries(db, learnerId, day, id) : [],
        active && user.id===learnerId ? goalWriter
          ? goalRequestEligible(db,env,learnerId,id,day).then(eligible=>({eligible:Number(eligible)}))
          : dailyNotebookRequestEligible(db, learnerId, id, day) : null,
        language && active ? callLocale.then(locale => readLanguageDayPlan(db, learnerId, id, day, locale)) : null,
        readArchiveRevision(db, learnerId, id, user.id===learnerId),
        active && goalWriter ? readAssignmentDayPlan(db,env,learnerId,id,day,language,user.id===learnerId) : null,
        active && user.id===learnerId ? notebookKnowledgeCoverage(db,learnerId,id) : null,
        user.id === learnerId && weeklyAiReferencesEnabled(env) ? readWeeklyAiReferences(db, learnerId, id, weeklyAiPilotNotebook(env)) : null,
      ]);
      const ownLocal=user.id===learnerId && user.role==='learner' && !query.has('learner');
      const grant=ownLocal ? localFractionGrant(env.LEARN_LOCAL_FRACTION_GRANT) : undefined;
      // A configured scoped mode never falls back to the full-link pilot.
      const localPin = env.LEARN_LOCAL_FRACTION_GRANT !== undefined
        ? grant?.learner===user.id && grant.subject===id ? grant : undefined
        : ownLocal ? localFractionPin(env.LEARN_LOCAL_FRACTION_REVIEW,user.id,id) : undefined;
      const localFractionReview = localPin ? await dueLocalFractionReview(db,localPin,now) : undefined;
      const transferPin = user.id===learnerId && user.role==='learner' && !query.has('learner')
        ? transferPilotPin(env,user.id,id) : undefined;
      const transferStatus = transferPin ? await readTransferPilotStatus(db,transferPin) : undefined;
      const transferReview = transferStatus && (await transferPersonalActor(db,env,user.id,req,user.profileMode)
        ? transferStatus : { personalSignInRequired: true });
      const setupAvailable=ownSpeaking && active && !!speakingNotebook && !!profileSpeakingConfig(env) &&
        !!await profileCandidate(db,env,learnerId,req);
      return Response.json({ subject, book: { ...book, knowledgeCoverage, transferReview, weeklyAiReferences, localFractionReview, week: active ? {
        assigned: counts[0]?.weekAssigned ?? 0, completed: counts[0]?.weekCompleted ?? 0,
      } : null, speakingNotebook: user.id===learnerId && !!speakingNotebook, speakingAvailable: !!speakingLocale || setupAvailable }, languagePlan: assignmentPlan && !("skills" in assignmentPlan) ? null : languagePlan, requests, today,
        ...(goalWriter ? {assignmentPlan,goalWriter} : {}),
        dailyRetryEnabled: active && user.id===learnerId && !language && (!goalWriter || subject.learningPurpose==='knowledge') &&
          env.OPENAI_ENABLED==='true',
        canRequestDaily: scope?.eligible===1, dailyRequestBlocked: scope?.eligible===0,
        archiveRevision, learningDay: day, nextCutoff: nextBerlinCutoff(day) },
        { headers: { ...headers, "Server-Timing": timing.header(), "X-LH-Profile": user.id } });
    }
    const {subject,steps}=await subjectWithRoadmap(db,learnerId,id,view==='overview'?null:
      await canonicalProfileAccess(db,env,req,user,learnerId));
    const progress=await readRoadmapProgress(db,learnerId,id,steps);
    if (view === 'overview') {
      const now = new Date();
      const reading = readNotebookOverview(db, learnerId, id, subject.legacyTrack, now);
      const [overview, report] = await Promise.all([
        reading, readNotebookReport(db, learnerId, id, reading, now, subject.roadmap),
      ]);
      return Response.json({ ...overview, report: { ...report, progress }, progress }, { headers: { ...headers, "Server-Timing": timing.header() } });
    }
    const details = await readSubjectSkills(db, learnerId, id);
    const day = berlinDay();
    const { results: study = [] } = await db.prepare(
      "SELECT day,sum(seconds)/60.0 AS minutes FROM study_time WHERE user_id=? AND day BETWEEN ? AND ? AND track IN (?,coalesce((SELECT legacy_track FROM subjects WHERE id=? AND learner_id=?),'')) GROUP BY day",
    ).bind(learnerId,addDays(day,-13),day,id,id,learnerId).all<{ day: string; minutes: number }>();
    const adaptive = usesAdaptivePlan(id, subject.legacyTrack, env.ADAPTIVE_PILOT_SUBJECT_ID);
    const activity = adaptive ? (await db.prepare(
      "SELECT DISTINCT a.day,coalesce(j.id,a.lesson_id) AS id,coalesce(j.title,json_extract(l.payload,'$.title')) AS title FROM attempts a JOIN learning_lessons l ON l.id=a.lesson_id LEFT JOIN language_assignments la ON la.reader_lesson_id=l.id LEFT JOIN language_journey_steps st ON st.assignment_id=la.id LEFT JOIN language_journeys j ON j.id=st.journey_id WHERE a.learner_id=? AND a.subject_id=? AND a.day BETWEEN ? AND ? ORDER BY a.day,id LIMIT 150",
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
  const mismatch = requireExpectedViewer(req, user);
  if (mismatch) return mismatch;
  if (req.headers.get('origin') !== new URL(req.url).origin) return Response.json({ error: 'Origin rejected' }, { status: 403, headers });
  try {
    const { id } = await context.params;
    if (!SUBJECT_ID.test(id)) return Response.json({ error: 'Not found' }, { status: 404, headers });
    const db = storage();
    const patch = parseSubjectPatch(await req.json());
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
    const subject = await updateSubject(db, learnerId, id, patch,new Date(),
      await canonicalProfileAccess(db,env,req,user,learnerId));
    subject.learnProfile = await showOwnerProfile(db, env, req, user, { id, learner_id: learnerId }) || undefined;
    return Response.json({ subject }, { headers: { ...headers, "X-LH-Profile": user.id } });
  } catch (error) {
    return apiFailure(error, 'Chưa lưu được thay đổi của sổ.', headers);
  }
}
