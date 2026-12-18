import { tutorAddress, type TutorSelf } from './address.ts';
import { requireExpectedViewer, type Viewer } from '../access.ts';
import { apiFailure } from '../api-error.ts';
import { berlinDay, cutoffFor } from '../daily-policy.ts';
import { addDays } from '../learner-model/rules.ts';
import { answerTutor, dispatchTutor } from './openai.ts';
import { tutorQuestion, TUTOR_DAY_LIMIT } from '../contracts/tutor.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { lessonTarget, privateHeaders } from '../lesson-v2/route-helpers.ts';
import { confirmTutorHelp, openTutorTurn, readTutorTurns } from './service.ts';

export async function postTutorConfirmation(req: Request, user: Viewer | null, storage: () => EvidenceDb, id: string) {
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  const viewerChanged = requireExpectedViewer(req, user);
  if (viewerChanged) return viewerChanged;
  try {
    const db = storage();
    const learnerId = await lessonTarget(db, user, req, id, 'edit_work');
    if (learnerId instanceof Response) return learnerId;
    const data = await req.json().catch(() => null) as {turnId?: unknown} | null;
    if (typeof data?.turnId !== 'string' || !/^tur_[a-f0-9-]{36}$/.test(data.turnId))
      return Response.json({error:'Lượt gợi ý không hợp lệ.'}, {status:400,headers:privateHeaders});
    return Response.json(await confirmTutorHelp(db,learnerId,id,data.turnId), {headers:privateHeaders});
  } catch (error) {
    return apiFailure(error,'Chưa ghi nhận được việc dùng gợi ý.',privateHeaders);
  }
}

export async function postTutor(req: Request, user: Viewer | null, storage: () => EvidenceDb, openai: {env: Cloudflare.Env; prompt:string; fetcher?:typeof fetch}) {
  const startedAt=Date.now();
  const timing={body_ms:0,access_ms:0,notebook_ms:0,open_turn_ms:0};
  let phase=Date.now();
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  const viewerChanged = requireExpectedViewer(req, user);
  if (viewerChanged) return viewerChanged;
  if (req.headers.get('origin') !== new URL(req.url).origin) {
    return Response.json({ error: 'Origin rejected' }, { status: 403, headers: privateHeaders });
  }
  try {
    const input = tutorQuestion.safeParse(await req.json());
    timing.body_ms=Date.now()-phase;
    if (!input.success) {
      return Response.json({ error: 'Chọn câu trong bài và nhập câu hỏi tối đa 500 ký tự.' }, { status: 400, headers: privateHeaders });
    }
    const db = storage();
    phase=Date.now();
    const learnerId = await lessonTarget(db, user, req, input.data.lessonId, 'edit_work');
    timing.access_ms=Date.now()-phase;
    if (learnerId instanceof Response) return learnerId;

    {
      phase=Date.now();
      const settings = await db.prepare(`SELECT l.subject_id FROM learning_lessons l
        JOIN subjects s ON s.id=l.subject_id WHERE l.id=? AND l.user_id=?`).bind(input.data.lessonId,learnerId)
        .first<{subject_id:string}>();
      if (!settings || openai.env.OPENAI_ENABLED !== 'true')
        return Response.json({error:'Gia sư hiện chưa khả dụng.'}, {status:403,headers:privateHeaders});
      timing.notebook_ms=Date.now()-phase;
      phase=Date.now();
      const turn = await openTutorTurn(db, learnerId, input.data, false);
      timing.open_turn_ms=Date.now()-phase;
      const encoder=new TextEncoder();
      const disconnect=new AbortController();
      const signal=AbortSignal.any([req.signal,disconnect.signal]);
      const stream=new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit=(event:string,data:object) => { if (!signal.aborted) try { controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); } catch { disconnect.abort(); } };
          try {
            const state=await answerTutor(db,openai.env,turn.id,openai.prompt,emit,openai.fetcher,10000,startedAt,timing,signal);
            if (state==='queued' && !signal.aborted) await dispatchTutor(openai.env,turn.id).catch(()=>console.error('Tutor queue dispatch failed; turn retained.'));
            if (state==='ineligible') { await db.prepare("UPDATE tutor_turns SET status='blocked' WHERE id=? AND status='queued'").bind(turn.id).run(); emit('error',{message:'Câu hỏi không còn trong bài đang làm.'}); }
          } catch { emit('error',{message:'Mở lại để xem trạng thái câu hỏi.'}); }
          finally { if (!disconnect.signal.aborted) controller.close(); }
        },
        cancel(){disconnect.abort();},
      });
      return new Response(stream,{headers:{...privateHeaders,'Content-Type':'text/event-stream; charset=utf-8'}});
    }
  } catch (error) {
    return apiFailure(error, 'Chưa gửi được câu hỏi.', privateHeaders);
  }
}

export async function getTutor(req: Request, user: Viewer | null, storage: () => EvidenceDb, id: string, enabled = true) {
  if (!user) return Response.json({ error: 'Sign in required' }, { status: 401, headers: privateHeaders });
  const viewerChanged = requireExpectedViewer(req, user);
  if (viewerChanged) return viewerChanged;
  try {
    const db = storage();
    const learnerId = await lessonTarget(db, user, req, id, 'read_work');
    if (learnerId instanceof Response) return learnerId;
    const turns = await readTutorTurns(db, learnerId, id);
    const day = berlinDay();
    const info = await db.prepare(`SELECT s.display_name,u.name AS account_name,s.tutor_self,s.tutor_call,coalesce(s.tutor_enabled,1) AS tutor_enabled,
      (SELECT count(*) FROM tutor_turns WHERE learner_id=? AND created_at>=? AND created_at<?) AS today
      FROM learning_lessons l LEFT JOIN "user" u ON u.id=l.user_id LEFT JOIN learner_settings s ON s.user_id=l.user_id
      WHERE l.id=? AND l.user_id=?`)
      .bind(learnerId,cutoffFor(day),cutoffFor(addDays(day,1)),id,learnerId)
      .first<{display_name:string|null;account_name:string|null;tutor_self:TutorSelf|null;tutor_call:string|null;tutor_enabled:number;today:number}>();
    const dayRemaining = Math.max(0, TUTOR_DAY_LIMIT-(info?.today ?? 0));
    return Response.json({ turns, displayName:info?.display_name ?? '', ...tutorAddress(info, info?.display_name?.trim() || info?.account_name || ''), enabled: enabled && !!info?.tutor_enabled,
      remaining: dayRemaining }, { headers: privateHeaders });
  } catch (error) {
    return apiFailure(error, 'Chưa đọc được các lượt hỏi gia sư.', privateHeaders);
  }
}
