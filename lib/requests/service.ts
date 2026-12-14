import { detectNotebookOnly, type SourceScope } from '../subjects/source-scope.ts';
import { parseSourceScope } from '../subjects/policy.ts';
import { randomId, sha256Hex } from '../hash.ts';
import { ApiError } from '../api-error.ts';
import { DEFAULT_LIMITS, exploreSubjectId, usesAdaptivePlan } from '../subjects/sql.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { enqueue, type QueueBindings } from '../ai-jobs/queue.ts';
import { goalWriterCohort, goalWriterForBook } from '../ai-jobs/goal-policy.ts';
import { learnProfileRequestReceipt } from '../ai-jobs/learn-profile-author.ts';
import type { BriefBindings } from '../subjects/learn-profile-scope.ts';
import { berlinDay } from '../daily-policy.ts';
import { addDays } from '../learner-model/rules.ts';
import { containsContactDetails } from '../automation/privacy.ts';
import { fixedGoalListenError, fixedGoalListenFocusForNote, germanFixedListenFocus, germanListeningSeedPin, isFixedGoalListenError, mandarinFixedListenFocus, verifiedFixedListeningSkill, type FixedGoalListenBindings, type FixedGoalListenFocus } from '../ai-jobs/fixed-goal-listen.ts';

/**
 * Requests to the planner (DATA-MODEL §2.1 learner_requests, PLAN H6.3).
 * explore and extra_practice become a plan job of their own; school_topic and note stay in the
 * notebook's context for 14 days.
 */
export type RequestKind = 'explore' | 'extra_practice' | 'school_topic' | 'note';
export type RequestMode = "learn" | "practice" | "personal";
export type RequestInput = { clientRequestId?: string; kind: RequestKind; subjectId: string | null; text: string; urgency: 'tonight' | 'now'; sourceScope?: SourceScope; adaptive?: { mode: RequestMode; clientRequestId: string; stepId?:string; focus?: FixedGoalListenFocus } };

export const REQUESTS_PER_HOUR = 10;
const kinds = new Set(['explore', 'extra_practice', 'school_topic', 'note']);
const bad = (message: string) => new ApiError(400, message);
const makeId = () => randomId('req_');

/** Planner instructions (school topics, notes) require the same access as editing notebook goals. */
export const needsGoalAccess = (kind: RequestKind) => kind === 'school_topic' || kind === 'note';

export function parseRequest(body: unknown): RequestInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('Yêu cầu không hợp lệ.');
  const value = body as Record<string, unknown>;
  const sourceScope = value.sourceScope === undefined ? undefined : parseSourceScope(value.sourceScope);
  if (value.mode !== undefined) {
    const { mode, clientRequestId, subjectId,stepId } = value;
    const note = typeof value.note === 'string' ? value.note.trim() : '';
    if (Object.keys(value).some(key => !['mode','clientRequestId','subjectId','note','stepId','sourceScope'].includes(key)) ||
        (mode !== 'learn' && mode !== 'practice' && mode !== 'personal') ||
        (stepId!==undefined&&(mode!=='practice'||typeof stepId!=='string'||!/^[-_:a-zA-Z0-9]{1,128}$/.test(stepId))) ||
        typeof clientRequestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(clientRequestId) ||
        typeof subjectId !== 'string' || !/^sub_[A-Za-z0-9]{6,40}$/.test(subjectId) ||
        (mode === 'personal' ? !note || note.length > 1000 || containsContactDetails(note) : !!note))
      throw bad('Kiểm tra nội dung yêu cầu và bỏ thông tin liên hệ.');
    // Exact, visible request only; never infer opt-in from arbitrary learner text.
    const focus = mode === 'personal' ? fixedGoalListenFocusForNote(note) : undefined;
    return { kind: 'extra_practice', subjectId, urgency: 'now', text: note || (mode === 'learn' ? 'Học mới' : 'Luyện tập'), sourceScope, adaptive: { mode, clientRequestId,...(typeof stepId==='string'?{stepId}:{}), ...(focus ? {focus} : {}) } };
  }
  const key = value.clientRequestId;
  if (key !== undefined && (value.kind !== 'extra_practice' || value.urgency !== 'now' ||
      typeof key !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key) ||
      typeof value.text !== 'string')) throw bad('Mã gửi không hợp lệ.');
  if (Object.keys(value).some((key) => !['kind', 'subjectId', 'text', 'urgency', 'sourceScope','clientRequestId'].includes(key))) throw bad('Yêu cầu có trường lạ.');
  if (!kinds.has(value.kind as string)) throw bad('Loại yêu cầu không hợp lệ.');
  const note = typeof value.text === 'string' ? value.text.trim() : '';
  const text = !note && value.kind === 'extra_practice' ? 'Bài tiếp theo' : note;
  if (text.length < 3 || text.length > 2000) throw bad('Nội dung cần 3–2000 ký tự.');
  if (containsContactDetails(text)) throw bad('Bỏ email hoặc số điện thoại khỏi yêu cầu.');
  const subjectId = value.subjectId === undefined || value.subjectId === null ? null : String(value.subjectId);
  if (subjectId !== null && !/^sub_[A-Za-z0-9]{6,40}$/.test(subjectId)) throw bad('Sổ không hợp lệ.');
  const kind = value.kind as RequestKind;
  if (kind !== 'explore' && !subjectId) throw bad('Chọn sổ cho yêu cầu này.');
  const urgency = value.urgency === 'now' ? 'now' : 'tonight';
  if (sourceScope && (!subjectId || needsGoalAccess(kind))) throw bad('Chỉ chọn phạm vi tài liệu khi xin bài trong sổ.');
  if (!subjectId && detectNotebookOnly(text)) throw bad('Chọn sổ có tài liệu để gửi yêu cầu này.');
  return { kind, subjectId, text, sourceScope, ...(key ? {clientRequestId:key} : {}), urgency: kind === 'explore' || kind === 'extra_practice' ? urgency : 'tonight' };
}

function requestedScope(input: RequestInput) {
  return input.sourceScope ?? (!needsGoalAccess(input.kind) && detectNotebookOnly(input.text) ? 'notebook' : undefined);
}

export async function createRequest(db: EvidenceDb, bindings: QueueBindings & FixedGoalListenBindings & BriefBindings, learnerId: string, createdBy: string, input: RequestInput, now = new Date()) {
  const subject = input.subjectId
    ? await db.prepare("SELECT id,status,legacy_track,source_scope FROM subjects WHERE id=? AND learner_id=? AND status IN ('setup','active')")
      .bind(input.subjectId, learnerId).first<{ id: string; status: string; legacy_track: string | null; source_scope: SourceScope | null }>()
    : null;
  if (input.subjectId && !subject) throw new ApiError(404, 'Không tìm thấy sổ.');
  const adaptive = !!subject && usesAdaptivePlan(subject.id, subject.legacy_track, bindings.ADAPTIVE_PILOT_SUBJECT_ID);
  if (input.adaptive) {
    if (!adaptive) throw new ApiError(404, 'Chưa mở cách xin bài này cho sổ.');
    if (subject?.status !== 'active') throw new ApiError(409, 'Hãy chờ bài đầu tiên của sổ.');
    return createAdaptiveRequest(db, bindings, learnerId, createdBy, input, input.adaptive, subject?.source_scope, now);
  }
  if (adaptive && !needsGoalAccess(input.kind))
    throw new ApiError(409, 'Chọn Học mới, Luyện tập hoặc Cá nhân hóa trong sổ.');
  if (input.clientRequestId) {
    if (createdBy !== learnerId || !subject || subject.status !== 'active' || !subject.legacy_track)
      throw new ApiError(403,'Hãy mở lại sổ bằng đúng hồ sơ.');
    const id = 'req_' + (await sha256Hex(learnerId + ':' + input.clientRequestId)).slice(0,20);
    const metadata = JSON.stringify({clientRequestId:input.clientRequestId,sourceScope:requestedScope(input)});
    const replay = async () => {
      const row = await db.prepare(`SELECT r.subject_id,r.kind,r.text,r.created_by,r.metadata,r.urgency,j.id AS linked
        FROM learner_requests r LEFT JOIN ai_jobs j ON j.id=r.job_id AND j.ref_id=r.id AND j.learner_id=r.learner_id
          AND j.subject_id=r.subject_id AND j.kind='plan' AND j.purpose='request'
          AND j.dedupe_key='plan:request:'||r.learner_id||':'||r.id
        WHERE r.id=? AND r.learner_id=?`).bind(id,learnerId).first();
      if (!row) return null;
      if (!row.linked || row.subject_id!==subject.id || row.kind!=='extra_practice' || row.text!==input.text ||
          row.created_by!==learnerId || row.metadata!==metadata || row.urgency!=='now')
        throw new ApiError(409,'Mã gửi không khớp với lượt đã lưu.');
      return readRequest(db,learnerId,id);
    };
    const prior = await replay();
    if (prior) return prior;
    const cap = await db.prepare("SELECT count(*) AS used FROM learning_lessons WHERE user_id=? AND assigned_date=? AND slot='extra'")
      .bind(learnerId,berlinDay(now)).first<{used:number}>();
    try {
      await enqueue(db,bindings,{kind:'plan',purpose:'request',subjectId:subject.id,learnerId,refId:id,
        tonight:(cap?.used ?? 0)>=2,extraAdmission:{text:input.text,metadata,hourlyLimit:REQUESTS_PER_HOUR}},now);
    } catch (error) {
      const confirmed = await replay();
      if (confirmed) return confirmed;
      throw error;
    }
    const confirmed = await replay();
    if (!confirmed) throw new ApiError(409,'Chưa xác nhận được lượt gửi. Hãy kiểm tra lại trong sổ.');
    return confirmed;
  }
  const recent = await db
    .prepare('SELECT count(*) AS n FROM learner_requests WHERE learner_id=? AND created_at>?')
    .bind(learnerId, new Date(now.getTime() - 3600000).toISOString())
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= REQUESTS_PER_HOUR) throw new ApiError(429, 'Bạn vừa gửi nhiều yêu cầu. Thử lại sau một giờ.');
  const scope = requestedScope(input);
  const id = makeId(),
    stamp = now.toISOString(),
    lasting = needsGoalAccess(input.kind);
  await db
    .prepare(
      `INSERT INTO learner_requests(id,learner_id,subject_id,kind,text,urgency,created_by,status,active_until,created_at,metadata)
       VALUES(?,?,?,?,?,?,?,'queued',?,?,?)`,
    )
    .bind(id, learnerId, input.subjectId, input.kind, input.text, input.urgency, createdBy, lasting ? addDays(berlinDay(now), 14) : null, stamp, scope ? JSON.stringify({sourceScope:scope}) : null)
    .run();
  if (lasting) return readRequest(db, learnerId, id);
  let tonight = input.urgency === 'tonight';
  if (input.kind === 'extra_practice' && !tonight) {
    const cap = await db.prepare(`SELECT
      count(*) AS used FROM learning_lessons WHERE user_id=? AND assigned_date=? AND slot='extra'`)
      .bind(learnerId, berlinDay(now))
      .first<{ used: number }>();
    tonight = (cap?.used ?? 0) >= 2;
  }
  // A full queue leaves the request queued; the admin sees the job cap alert.
  let jobSubjectId = input.subjectId;
  if (!jobSubjectId && input.kind==='explore' && goalWriterCohort(bindings,berlinDay(now)).includes(learnerId)) {
    jobSubjectId = await exploreSubjectId(learnerId);
    await db.prepare(`INSERT OR IGNORE INTO subjects(id,learner_id,title,template,goal,limits,weight,status,system_kind,created_by,created_at,updated_at)
      SELECT ?,?,'Khám phá','skill','Trả lời câu hỏi của người học',?,1,'active','explore','system',?,?
      WHERE EXISTS(SELECT 1 FROM user WHERE id=? AND status='active')`).bind(jobSubjectId,learnerId,JSON.stringify(DEFAULT_LIMITS),stamp,stamp,learnerId).run();
  }
  const job = await enqueue(
    db,
    bindings,
    { learnerId, kind: 'plan', purpose: 'request', subjectId: jobSubjectId, refId: id, tonight },
    now,
  ).catch((error) => {
    console.error('Request job not queued:', error instanceof Error ? error.message : error);
    return null;
  });
  if (job?.id) await db.prepare("UPDATE learner_requests SET status='in_job',job_id=? WHERE id=? AND status='queued'").bind(job.id, id).run();
  return readRequest(db, learnerId, id);
}

async function createAdaptiveRequest(db: EvidenceDb, bindings: QueueBindings & FixedGoalListenBindings & BriefBindings, learnerId: string, createdBy: string, input: RequestInput, metadata: NonNullable<RequestInput['adaptive']>, defaultScope: SourceScope | null | undefined, now: Date) {
  if(metadata.stepId&&!(await db.prepare("SELECT id FROM roadmap_steps WHERE id=? AND subject_id=? AND learner_id=? AND status IN ('practising','passed','placed')")
   .bind(metadata.stepId,input.subjectId,learnerId).first()))throw bad('Bước học không còn phù hợp.');
  const id = 'req_' + (await sha256Hex(learnerId + ':' + metadata.clientRequestId)).slice(0, 20);
  const scope = requestedScope(input);
  const oldMetadata = JSON.stringify(metadata);
  const encoded = scope ? JSON.stringify({...metadata,sourceScope:scope}) : oldMetadata;
  const existing = () => db.prepare('SELECT * FROM learner_requests WHERE id=? AND learner_id=?').bind(id, learnerId).first<Record<string, unknown>>();
  let row = await existing();
  if (!row) {
    const seedAuthorized = metadata.focus === germanFixedListenFocus && input.subjectId && defaultScope !== 'notebook' &&
      germanListeningSeedPin(bindings, learnerId, input.subjectId);
    if (metadata.focus && (!input.subjectId || (scope ?? defaultScope) === 'notebook' || bindings.OPENAI_ENABLED !== 'true' ||
        !goalWriterForBook(bindings, berlinDay(now), learnerId, input.subjectId) ||
        (!seedAuthorized && !await verifiedFixedListeningSkill(db, bindings, learnerId, input.subjectId, metadata.focus))))
      throw new ApiError(409, metadata.focus === mandarinFixedListenFocus
        ? 'Sổ này chưa mở bài nghe mẫu tiếng Trung hoặc yêu cầu chỉ dùng tài liệu trong sổ.' : fixedGoalListenError(metadata.focus));
    const receipt = metadata.mode === 'learn' && createdBy === learnerId && input.subjectId && (scope ?? defaultScope) !== 'notebook'
      ? learnProfileRequestReceipt(bindings, learnerId, input.subjectId) : null;
    await db.prepare(`INSERT OR IGNORE INTO learner_requests
      (id,learner_id,subject_id,kind,text,urgency,created_by,status,created_at,metadata${receipt ? ',learn_profile_receipt' : ''})
      SELECT ?,?,?,'extra_practice',?,'now',?,'queued',?,?${receipt ? `,(${receipt.sql})` : ''}
      WHERE (SELECT count(*) FROM learner_requests WHERE learner_id=? AND metadata IS NOT NULL AND created_at>?)<20`)
      .bind(id, learnerId, input.subjectId, input.text, createdBy, now.toISOString(), encoded,
        ...(receipt?.bindings ?? []), learnerId, new Date(now.getTime()-600000).toISOString()).run();
    row = await existing();
    if (!row) throw new ApiError(429, 'Bạn vừa gửi nhiều yêu cầu. Thử lại sau ít phút.');
  }
  const legacyReplay = !input.sourceScope && row.metadata === oldMetadata;
  if ((!legacyReplay && row.metadata !== encoded) || row.subject_id !== input.subjectId || row.text !== input.text)
    throw new ApiError(409, 'Mã gửi đã dùng cho một yêu cầu khác.');
  if (legacyReplay && scope && ['queued','in_job'].includes(String(row.status))) {
    await db.prepare(`UPDATE learner_requests SET metadata=?
      WHERE id=? AND learner_id=? AND metadata=? AND status IN ('queued','in_job')`)
      .bind(encoded,id,learnerId,oldMetadata).run();
  }
  if (!row.job_id && row.status === 'queued') {
    const job = await enqueue(db, bindings, { learnerId, subjectId: input.subjectId, kind: 'plan', purpose: 'request', refId: id, adaptiveRequest: true }, now);
    if (job.id) await db.prepare("UPDATE learner_requests SET status='in_job',job_id=? WHERE id=? AND learner_id=? AND status='queued'").bind(job.id,id,learnerId).run();
  }
  return readRequest(db, learnerId, id);
}
function requestView(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    mode: row.metadata ? (JSON.parse(String(row.metadata)) as { mode: RequestMode }).mode ?? null : null,
    subjectId: (row.subject_id as string | null) ?? null,
    kind: row.kind as RequestKind,
    text: row.text as string,
    urgency: row.urgency as 'tonight' | 'now',
    byLearner: row.created_by === row.learner_id,
    status: row.status as string,
    deferred: row.job_trigger === 'deferred',
    jobStatus: (row.job_status as string | null) ?? null,
    activeUntil: (row.active_until as string | null) ?? null,
    resultLessonId: (row.result_lesson_id as string | null) ?? null,
    responseNote: (row.response_note as string | null) ??
      (row.job_status === 'failed' && isFixedGoalListenError(row.job_error) ? String(row.job_error) : null),
    createdAt: row.created_at as string,
    processedAt: (row.processed_at as string | null) ?? null,
  };
}

export async function readRequest(db: EvidenceDb, learnerId: string, id: string) {
  const row = await db.prepare('SELECT r.*,j.trigger AS job_trigger,j.status AS job_status,j.error AS job_error FROM learner_requests r LEFT JOIN ai_jobs j ON j.id=r.job_id WHERE r.id=? AND r.learner_id=?').bind(id, learnerId).first<Record<string, unknown>>();
  if (!row) throw new ApiError(404, 'Không tìm thấy yêu cầu.');
  return requestView(row);
}

export async function listRequests(db: EvidenceDb, learnerId: string, subjectId: string | null = null, offset = 0) {
  const { results = [] } = await db
    .prepare('SELECT r.*,j.trigger AS job_trigger,j.status AS job_status,j.error AS job_error FROM learner_requests r LEFT JOIN ai_jobs j ON j.id=r.job_id WHERE r.learner_id=? AND (? IS NULL OR r.subject_id=?) ORDER BY r.created_at DESC,r.rowid DESC LIMIT 30 OFFSET ?')
    .bind(learnerId, subjectId, subjectId, offset)
    .all<Record<string, unknown>>();
  return results.map(requestView);
}
