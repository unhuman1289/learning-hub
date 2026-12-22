import { ApiError } from '../api-error.ts';
import type { Job } from '../ai-jobs/context/common.ts';
import type { EvidenceDb } from '../evidence/submit.ts';

// This is part of the build, independent of notebook permission and rollout flags.
export const measuredListeningAuthoring = false;
export const listeningAuthoringRevision = 1;

export const heldListeningAuthoringSql = `kind='plan' AND coalesce(assignment_protocol,0)<>1
  AND json_extract(CASE WHEN json_valid(runner) THEN runner ELSE '{}' END,'$.listeningAuthoringRevision') IS ${listeningAuthoringRevision}`;
const extendedListeningSubjectSql = `EXISTS (
  SELECT 1 FROM subjects s LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
  WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id
    AND s.sensitivity='normal' AND coalesce(c.tts_enabled,1)=1)`;
export const extendedListeningWriteSql = `(${heldListeningAuthoringSql}) AND ${extendedListeningSubjectSql}`;

export function isMeasuredListeningLease(job: Job) {
  if (job.kind !== 'plan' || job.assignment_protocol === 1 || !job.runner) return false;
  try { return JSON.parse(job.runner)?.listeningAuthoringRevision === listeningAuthoringRevision; }
  catch { return false; }
}

// Fence only jobs that actually attempt extended speech. Short leases can
// continue on the older writer during a code rollback.
export async function markExtendedListeningLease(db: EvidenceDb, job: Job, now = new Date()) {
  if (!measuredListeningAuthoring || !await db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='listening_original_voices'",
  ).first()) throw new ApiError(409,listeningAuthoringHeldMessage);
  const result = await db.prepare(`UPDATE ai_jobs
    SET runner=json_set(runner,'$.listeningAuthoringRevision',${listeningAuthoringRevision})
    WHERE id=? AND kind='plan' AND coalesce(assignment_protocol,0)<>1 AND status='leased'
      AND lease_client_id=? AND lease_token_sha256=? AND context_hash=? AND apply_token IS NULL
      AND lease_expires_at>? AND expires_at>? AND ${extendedListeningSubjectSql}`)
    .bind(job.id,job.lease_client_id,job.lease_token_sha256,job.context_hash,now.toISOString(),now.toISOString()).run();
  if (!result.meta.changes) throw new ApiError(409,listeningAuthoringHeldMessage);
}

export function holdsListeningLease(job: Job) {
  return !measuredListeningAuthoring && ['queued','leased','prepared'].includes(job.status) && isMeasuredListeningLease(job);
}

export const listeningAuthoringHeldMessage = 'Bản soạn Nghe đang chờ phiên bản hỗ trợ. Đọc lại trạng thái công việc.';

export function assertListeningLeaseAvailable(job: Job) {
  if (holdsListeningLease(job)) throw new ApiError(409,listeningAuthoringHeldMessage);
}
