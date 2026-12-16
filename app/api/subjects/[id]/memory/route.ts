import { env } from 'cloudflare:workers';
import { sameAccountPersonalGuard } from '../../../../../lib/auth/same-account-personal';
import { storage } from '../../../../../db/storage';
import { ApiError, apiFailure } from '../../../../../lib/api-error';
import { getHubUser } from '../../../../../lib/auth/session';
import { berlinDay } from '../../../../../lib/daily-policy';
import { addDays } from '../../../../../lib/learner-model/rules';
import { sha256Hex } from '../../../../../lib/hash';
import { appendMemoryEvidenceNote, memoryEvidenceNote, notebookMemoryEvidenceSql, previousProfileWeek, weeklyProfileEvidenceSql, weeklyPracticePriority, weeklyPracticeAuthorRoleSql } from '../../../../../lib/subjects/notebook-memory-evidence';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{id:string}> };
const headers = { 'Cache-Control':'private, no-store' };
const missing = () => new ApiError(404,'Không tìm thấy Hồ sơ học.');
const activeOwner = "EXISTS (SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active')";
type Memory = { body:string; revision:number };

async function respond(req:Request, context:Context) {
  try {
    const db = storage();
    const user = await getHubUser(db,req.headers);
    if (!user) throw new ApiError(401,'Cần đăng nhập.');
    const {id} = await context.params;
    const url = new URL(req.url);
    if (!/^sub_[0-9a-f]{20}$/.test(id) || url.searchParams.has('learner') ||
      req.headers.get('X-LH-Profile') !== user.id ||
      (user.role !== 'learner' && (user.role !== 'admin' || user.profileMode))) throw missing();
    const owned = `s.id=? AND s.learner_id=? AND s.status<>'archived' AND ${activeOwner}`;
    const params = [id,user.id];
    const personal = user.profileMode ? await sameAccountPersonalGuard(db,env,req,user.id) : null;
    const needsSignIn = () => new ApiError(403,'Hãy xác minh trên thiết bị này trong Hồ sơ → Cài đặt cá nhân → Bài Nói, rồi mở lại Hồ sơ học. Không cần bật Bài Nói. Nếu hồ sơ chưa có mục xác minh này, hiện chưa mở được ghi chú.', 'memory_personal_sign_in');
    const deny = async (): Promise<never> => {
      if (!await db.prepare(`SELECT 1 FROM subjects s WHERE ${owned}`).bind(...params).first()) throw missing();
      throw needsSignIn();
    };
    if (user.profileMode && !personal) await deny();
    const scope = personal ? `${owned} AND ${personal.sql}` : owned;
    const bound = [...params,...(personal?.params ?? [])];
    const confirmed = { ...headers, 'X-LH-Profile': user.id };
    if (req.method === 'GET' && url.searchParams.get('weekly') === '1') {
      const {from,through} = previousProfileWeek(berlinDay());
      const weekly = await db.prepare(`SELECT CASE WHEN s.status='active' AND s.sensitivity='normal'
        AND s.created_by=s.learner_id AND s.legacy_track IS NULL AND s.system_kind IS NULL
        THEN (${weeklyProfileEvidenceSql}) END AS evidence,s.source_scope,s.source_scope_review_pending,(${weeklyPracticeAuthorRoleSql}) AS canAuthor
        FROM subjects s WHERE ${scope}`)
        .bind(from,through,...bound).first<{evidence:string|null;source_scope:string|null;source_scope_review_pending:number;canAuthor:number}>();
      if (!weekly) return await deny();
      const facts=weekly.evidence ? JSON.parse(weekly.evidence) : null;
      const note=memoryEvidenceNote(facts);
      const approach=weekly.canAuthor===1 && weekly.source_scope==='supplemental' && !weekly.source_scope_review_pending && weeklyPracticePriority(facts)
        ? 'Với bài phù hợp, Learn sẽ mở đầu bằng một ví dụ ngắn rồi cho bạn tự luyện.' : null;
      return Response.json({weekly: note ? 'Tuần trước · ' + note : null,approach},{headers:confirmed});
    }
    if (req.method === 'GET') {
      const row = await db.prepare(`SELECT coalesce(m.body,'') body,coalesce(m.revision,0) revision
        FROM subjects s LEFT JOIN notebook_memory m ON m.subject_id=s.id AND m.owner_id=s.learner_id WHERE ${scope}`)
        .bind(...bound).first<Memory>();
      if (!row) return await deny();
      return Response.json(row,{headers:confirmed});
    }
    if (req.headers.get('Origin') !== url.origin) throw new ApiError(403,'Nguồn yêu cầu không hợp lệ.');
    const limit = 26000;
    if (Number(req.headers.get('Content-Length')) > limit) throw new ApiError(413,'Ghi chú quá dài.');
    const serialized = await req.text();
    if (serialized.length > limit) throw new ApiError(413,'Ghi chú quá dài.');
    let body;
    try { body = JSON.parse(serialized); } catch { throw new ApiError(400,'Ghi chú không hợp lệ.'); }
    if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || body.revision >= Number.MAX_SAFE_INTEGER)
      throw new ApiError(400,'Ghi chú không hợp lệ.');
    const revision = body.revision as number;
    const stale = () => new ApiError(409,'Hồ sơ học vừa đổi ở nơi khác. Bản đang gõ vẫn còn.', 'memory_stale');
    const changedEvidence = () => new ApiError(409,'Kết quả học vừa thay đổi. Hãy xem lại gợi ý.', 'memory_evidence_stale');
    const revisionSql = "coalesce((SELECT m.revision FROM notebook_memory m WHERE m.subject_id=s.id AND m.owner_id=s.learner_id),0)";
    let text: string;
    let finalizeScope = scope;
    let finalizeParams: (string|number)[] = bound;
    if (req.method === 'POST') {
      if (body.action !== 'preview' && (body.action !== 'apply' || typeof body.evidenceKey !== 'string' || !/^[a-f0-9]{64}$/.test(body.evidenceKey)))
        throw new ApiError(400,'Yêu cầu xem gợi ý không hợp lệ.');
      const active = `${scope} AND s.created_by=s.learner_id AND s.status='active' AND s.sensitivity='normal'
        AND s.legacy_track IS NULL AND s.system_kind IS NULL`;
      const through = berlinDay();
      const from = addDays(through,-29);
      // The window and the membership/consent boundary are validated on both review and apply.
      // No raw learning evidence or IDs are returned to the browser or sent to a provider.
      const current = await db.prepare(`SELECT coalesce(m.body,'') body,coalesce(m.revision,0) revision,
        (${notebookMemoryEvidenceSql}) evidence FROM subjects s LEFT JOIN notebook_memory m
        ON m.subject_id=s.id AND m.owner_id=s.learner_id WHERE ${active}`)
        .bind(from,through,...bound).first<Memory & {evidence:string}>();
      if (!current) {
        if (!await db.prepare(`SELECT 1 FROM subjects s WHERE ${scope}`).bind(...bound).first()) return await deny();
        if (body.action === 'preview') return Response.json({status:'unavailable'},{headers:confirmed});
        throw changedEvidence();
      }
      if (current.revision !== revision) throw stale();
      const proposal = memoryEvidenceNote(JSON.parse(current.evidence));
      const proposed = proposal && appendMemoryEvidenceNote(current.body,proposal);
      // The fingerprint is not an authorization credential: same-origin/auth and database checks
      // still gate every application. It only binds the reviewed aggregate and original note version.
      const evidenceKey = proposal && await sha256Hex(JSON.stringify([id,user.id,revision,from,through,current.evidence]));
      if (body.action === 'preview') return Response.json(proposed
        ? {status:'ready',note:proposal,evidenceKey}
        : {status:!proposal ? 'not_enough' : current.body.split('\n').includes(proposal) ? 'already_saved' : 'too_long'},
        {headers:confirmed});
      if (!proposed || body.evidenceKey !== evidenceKey) throw changedEvidence();
      text = proposed;
      // Fence a correction, new result, eligibility loss, or revocation occurring after the snapshot.
      finalizeScope = `${active} AND (${notebookMemoryEvidenceSql})=?`;
      finalizeParams = [...bound,from,through,current.evidence];
    } else {
      if (typeof body?.body !== 'string' || body.body.length > 4000) throw new ApiError(400,'Ghi chú không hợp lệ.');
      text = body.body;
    }
    // Keep an empty row after clearing so stale forms cannot recreate the old text.
    const written = await db.prepare(`INSERT INTO notebook_memory(subject_id,owner_id,body,revision)
      SELECT s.id,s.learner_id,?,1 FROM subjects s WHERE ${finalizeScope} AND ?=${revisionSql}
      ON CONFLICT(subject_id) DO UPDATE SET body=excluded.body,revision=notebook_memory.revision+1
      WHERE notebook_memory.owner_id=excluded.owner_id AND notebook_memory.revision=?
      RETURNING body,revision`).bind(text,...finalizeParams,revision,revision).first<Memory>();
    if (!written) {
      const current = await db.prepare(`SELECT ${revisionSql} AS revision FROM subjects s WHERE ${scope}`).bind(...bound).first<{revision:number}>();
      if (!current) return await deny();
      if (req.method === 'POST' && current.revision === revision) throw changedEvidence();
      throw stale();
    }
    return Response.json(written,{headers:confirmed});
  } catch (error) {
    if (error instanceof ApiError) return apiFailure(error,'Chưa mở hoặc lưu được Hồ sơ học.',headers);
    // Do not write Memory content or bound database values into logging.
    return Response.json({error:'Chưa mở hoặc lưu được Hồ sơ học.'},{status:503,headers});
  }
}

export { respond as GET, respond as PATCH, respond as POST };
