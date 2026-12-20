import { holdsListeningLease, listeningAuthoringHeldMessage } from '../../../../../lib/audio/listening-authoring';
import { assertManagedListeningCurrent, managedListeningCapability } from '../../../../../lib/ai-jobs/managed-listening';
import { assertTransferRevisitCurrent } from '../../../../../lib/ai-jobs/error-revisit';
import { assertManagedExtraCurrent, assertManagedWrittenCurrent } from '../../../../../lib/ai-jobs/managed-engine';
import { sourceScopeCapability } from '../../../../../lib/subjects/source-scope';
import { assertJobKnowledgeScope } from '../../../../../lib/knowledge/service';
import { languageJourneyCapability, languageScenarioCapability, languagePlanCapability } from '../../../../../lib/contracts/language-plan';
import { goalAssignmentCapability } from '../../../../../lib/contracts/goal-assignment';
import { notebookIntentCapability } from '../../../../../lib/subjects/intent';
import { aiSubjects } from '../../../../../lib/ai-controls';
import { uploadAudio } from '../../../../../lib/audio/upload';
import { callKnowledgeTool,routeKnowledge } from '../../../../../lib/knowledge/tools';
import { knowledgePreview } from '../../../../../lib/knowledge/preview';
import {readBoundedText} from '../../../../../lib/mcp/body';
import { sendAlertDigest } from '../../../../../lib/alerts';
import { env } from 'cloudflare:workers';
import { z } from 'zod/v4';
import { storage } from '../../../../../db/storage';
import { authorizeAutomation, authorizeKnowledgePreview } from '../../../../../lib/auth/automation';
import { apiFailure, ApiError } from '../../../../../lib/api-error';
import { leaseJobs, leasedJob, readJob, heartbeat, permits, failLeasedJob } from '../../../../../lib/ai-jobs/lease';
import { applyResult } from '../../../../../lib/ai-jobs/result';
import { planContext, planResult, assessContext, assessResult } from '../../../../../lib/contracts/ai-common';
import { lessonPackageV2 } from '../../../../../lib/contracts/lesson-items';
import { lessonPackageV3, ttsVoices } from '../../../../../lib/contracts/lesson-package-v3';
import { historyMarkdown, readHistory } from '../../../../../lib/history';
import { learnerStatus } from '../../../../../lib/status';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };
const previewPath = '/api/automation/v2/knowledge/preview';
const leaseBody = z
  .object({
    kinds: z
      .array(z.enum(['plan', 'assess']))
      .min(1)
      .max(2),
    purposes: z
      .array(z.enum(['daily', 'initial', 'request', 'submission', 'recheck']))
      .max(5)
      .optional(),
    triggers: z
      .array(z.enum(['scheduled', 'on_demand', 'deferred']))
      .max(3)
      .optional(),
    subjectIds: z.array(z.string().regex(/^sub_[0-9a-f]{20}$/)).min(1).max(20).optional(),
    max: z.number().int().min(1).max(5),
    runner: z.object({ name: z.string().min(1).max(80), version: z.string().max(80), model: z.string().max(120) }).strict(),
    capabilities: z
      .array(z.enum(['vision', 'adaptive-plan', 'local-grading', managedListeningCapability, 'lesson-v3', 'roadmap-v2', notebookIntentCapability, languagePlanCapability, languageScenarioCapability, languageJourneyCapability, goalAssignmentCapability, sourceScopeCapability, 'tts']))
      .max(9)
      .optional(),
    ttsVoices: ttsVoices.optional(),
  })
  .strict();
// Building JSON Schema costs real CPU; do it once per isolate.
let schemas: Record<string, unknown> | undefined;
function contractSchemas() {
  schemas ??= Object.fromEntries(
    Object.entries({
      'lesson-package/2': lessonPackageV2,
      'lesson-package/3': lessonPackageV3,
      'plan-context/1': planContext,
      'plan-result/1': planResult,
      'assess-context/1': assessContext,
      'assess-result/1': assessResult,
    }).map(([k, schema]) => [k, z.toJSONSchema(schema)]),
  );
  return schemas;
}
async function route(req: Request, context: { params: Promise<{ path: string[] }> }) {
  try {
    const { path } = await context.params;
    if (path.length === 2 && path[0] === 'knowledge' && path[1] === 'preview' && new URL(req.url).pathname === previewPath) {
      if (req.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
      const auth = await authorizeKnowledgePreview(req, env);
      if ('response' in auth) return auth.response;
      const { scopes, learnerIds, purposes, triggers } = auth.client;
      if (scopes.length !== 1 || learnerIds || purposes || triggers) throw new ApiError(403, 'Cần kết nối riêng chỉ có quyền đọc bản xem trước.');
      const contentLength = req.headers.get('Content-Length');
      if (req.url.split('#', 1)[0].includes('?') || req.body || req.headers.has('Transfer-Encoding') || (contentLength !== null && contentLength !== '0')) {
        throw new ApiError(400, 'Bản xem trước không nhận tham số hoặc nội dung yêu cầu.');
      }
      return Response.json(await knowledgePreview(storage()), { headers });
    }
    if(path[0]==='knowledge'){
      const auth=await authorizeAutomation(req,env,'knowledge:write');
      if('response' in auth)return auth.response;
      if(auth.client.scopes.some(scope=>scope!=='knowledge:write'))throw new ApiError(403,'Cần kết nối chỉ có quyền tri thức.');
      const raw=req.method==='POST'?await readBoundedText(req,512*1024):'';
      if(raw===null)throw new ApiError(413,'Body vượt 512 KB.');
      let payload:unknown={};
      try{if(raw)payload=JSON.parse(raw);}catch{throw new ApiError(400,'JSON không hợp lệ.');}
      const call=routeKnowledge(req.method,path.slice(1),new URL(req.url),payload);
      return Response.json(await callKnowledgeTool(storage(),{clientId:'rest:'+auth.client.id},call.name,call.input),{headers});
    }
    let auth = await authorizeAutomation(req, env, 'jobs:plan');
    if ('response' in auth && auth.response.status === 403) auth = await authorizeAutomation(req, env, 'jobs:assess');
    if ('response' in auth) return auth.response;
    const db = storage();
    const token = req.headers.get('X-Lease-Token');
    const client = auth.client;
    let body: unknown;
    if (req.method === 'POST') {
      const raw = await req.text();
      if (new TextEncoder().encode(raw).length > 512 * 1024) throw new ApiError(413, 'Body vượt 512 KB.');
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        throw new ApiError(400, 'JSON không hợp lệ.');
      }
    }
    if (path.join('/') === 'schema' && req.method === 'GET') return Response.json({ contracts: contractSchemas() }, { headers });
    if (path.join('/') === 'jobs/lease' && req.method === 'POST') {
      const input = leaseBody.safeParse(body);
      if (!input.success) throw new ApiError(400, 'Lease request không hợp lệ.');
      return Response.json({ jobs: await leaseJobs(db, client, { ...input.data, excludeSubjectIds: await aiSubjects(db, env) }, env.ENVIRONMENT ?? 'unknown', new Date(), env) }, { headers });
    }
    // Read-only history for profiles explicitly granted to this client.
    if (path[0] === 'history' && path.length === 2 && req.method === 'GET') {
      if (!client.scopes.includes('history:read') || !client.learnerIds?.includes(path[1])) throw new ApiError(404, 'Không tìm thấy hồ sơ.');
      const name = await db
        .prepare('SELECT coalesce(s.display_name,u.name) AS name FROM user u LEFT JOIN learner_settings s ON s.user_id=u.id WHERE u.id=?')
        .bind(path[1])
        .first<{ name: string }>();
      if (!name) throw new ApiError(404, 'Không tìm thấy hồ sơ.');
      return new Response(historyMarkdown(name.name, await readHistory(db, path[1], { days: 3660, limit: 2000 })), {
        headers: { ...headers, 'Content-Type': 'text/markdown; charset=utf-8' },
      });
    }
    // Read-only status for ChatGPT Project v7 (L6.2), same scope and profile list as history.
    if (path[0] === 'status' && path.length === 2 && req.method === 'GET') {
      if (!client.scopes.includes('history:read') || !client.learnerIds?.includes(path[1])) throw new ApiError(404, 'Không tìm thấy hồ sơ.');
      return Response.json(await learnerStatus(db, path[1]), { headers });
    }
    if (path[0] !== 'jobs' || !/^job_[a-f0-9]{20}$/.test(path[1] ?? '')) throw new ApiError(404, 'Không tìm thấy công việc.');
    const id = path[1],
      action = path[2];
    if (!action && req.method === 'GET') {
      const job = await readJob(db, id);
      if (!job || job.lease_client_id !== client.id || !permits(client, job)) throw new ApiError(404, 'Không tìm thấy công việc.');
      return Response.json(
        {
          status: job.status,
          outcome: job.outcome ? JSON.parse(job.outcome) : null,
          resultHash: job.prepared_result_hash ?? job.result_hash,
          finishedAt: (job as unknown as { finished_at: string | null }).finished_at,
          error: holdsListeningLease(job) ? listeningAuthoringHeldMessage : (job as unknown as { error: string | null }).error,
        },
        { headers },
      );
    }
    if (action === 'result' && req.method === 'POST') {
      const now = new Date();
      const result = await applyResult(
        db,
        client,
        id,
        token,
        body,
        new URL(req.url).searchParams.get('dryRun') === '1',
        now,
        env.AI_PRICE_TABLE,
        env.UPLOADS,
        env.OPENAI_API_KEY && env.UPLOADS ? await aiSubjects(db, env, true) : [],
        { speaking: env, managedEngineIssuance: env.LEARN_ENGINE_REV2_ENABLED, managedListeningIssuance: env.LEARN_ENGINE_REV2_LISTEN_ENABLED, managedExtraIssuance: env.LEARN_ENGINE_REV2_EXTRA_ENABLED },
      );
      // Email only when the third failed check ends the job; the 06:00 digest covers the rest.
      if (result.status === 422 && (await readJob(db, id))?.status === 'failed') await sendAlertDigest(db, env).catch(() => {});
      return Response.json(result, { status: result.status, headers });
    }
    if (action === 'heartbeat' && req.method === 'POST') return Response.json(await heartbeat(db, client, id, token), { headers });
    const job = await leasedJob(db, client, id, token);
    if (action === 'audio' && path.length === 4 && req.method === 'PUT') {
      if (job.assignment_protocol === 1 || (job.context_snapshot && JSON.parse(job.context_snapshot).managedEngineExtra))
        throw new ApiError(403, 'Lượt soạn này chỉ dùng ngữ liệu văn bản.');
      if (!env.UPLOADS) throw new ApiError(503, 'Kho âm thanh chưa được cấu hình.');
      const verify = async () => {
        const current = await leasedJob(db,client,id,token);
        await assertManagedListeningCurrent(db,current,JSON.parse(current.context_snapshot!),env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
        return current;
      };
      return Response.json(await uploadAudio(db, env.UPLOADS, req, await verify(), path[3], verify), { headers });
    }
    if (action === 'context' && req.method === 'GET') {
      await assertJobKnowledgeScope(db,job);
      const context = JSON.parse(job.context_snapshot!);
      if (Object.hasOwn(context, 'learnProfileReceipt')) throw new ApiError(403, 'Lượt này chỉ dùng hàng đợi nội bộ.');
      await assertTransferRevisitCurrent(db,job,env,context.errorRevisitTarget);
      await assertManagedWrittenCurrent(db,job,context,env.LEARN_ENGINE_REV2_ENABLED);
      await assertManagedListeningCurrent(db,job,context,env.LEARN_ENGINE_REV2_LISTEN_ENABLED);
      await assertManagedExtraCurrent(db,job,context,env.LEARN_ENGINE_REV2_EXTRA_ENABLED);
      delete context.weeklyPracticeProof;
      delete context.managedEngineListening;
      delete context.listeningRevision;
      // A lease saved by an earlier release may still have the private playback receipt.
      for (const attempt of context.attempts ?? []) delete attempt.listening;
      return Response.json(context, { headers });
    }
    if (action === 'fail' && req.method === 'POST') {
      const input = z
        .object({ error: z.string().min(1).max(1000), retryable: z.boolean() })
        .strict()
        .safeParse(body);
      if (!input.success) throw new ApiError(400, 'Fail request không hợp lệ.');
      const result = await failLeasedJob(db, job, input.data.retryable);
      if (result.status === 'failed') await sendAlertDigest(db, env).catch(() => {});
      return Response.json(result, { headers });
    }
    if (action === 'attachments' && path[3] && req.method === 'GET') {
      if (!client.scopes.includes('attachments:read')) throw new ApiError(403, 'Client không có quyền đọc ảnh.');
      const snapshot = JSON.parse(job.context_snapshot!) as { attempts?: { attachments: { attachmentId: string; expired: boolean }[] }[] };
      if (!snapshot.attempts?.some((a) => a.attachments.some((img) => img.attachmentId === path[3] && !img.expired)))
        throw new ApiError(404, 'Ảnh không thuộc lease.');
      const image = await db
        .prepare('SELECT r2_key,mime FROM attachments WHERE id=? AND learner_id=? AND deleted_at IS NULL AND expires_at>?')
        .bind(path[3], job.learner_id, new Date().toISOString())
        .first<{ r2_key: string; mime: string }>();
      if (!image || !env.UPLOADS) throw new ApiError(404, 'Ảnh đã hết hạn.');
      const object = await env.UPLOADS.get(image.r2_key);
      if (!object) throw new ApiError(404, 'Không tìm thấy ảnh.');
      return new Response(object.body, { headers: { ...headers, 'Content-Type': image.mime, 'X-Content-Type-Options': 'nosniff' } });
    }
    throw new ApiError(404, 'Không tìm thấy endpoint.');
  } catch (e) {
    return apiFailure(e, 'Chưa xác nhận thao tác. Đọc lại job trước khi thử.', headers);
  }
}
export const GET = route,
  POST = route,
  PUT = route;
