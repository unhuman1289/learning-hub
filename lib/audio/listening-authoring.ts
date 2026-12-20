import { ApiError } from '../api-error.ts';
import type { Job } from '../ai-jobs/context/common.ts';

// This is part of the build, independent of notebook permission and rollout flags.
export const measuredListeningAuthoring = false;
export const listeningAuthoringRevision = 1;

export const heldListeningAuthoringSql = `kind='plan' AND coalesce(assignment_protocol,0)<>1
  AND json_extract(CASE WHEN json_valid(runner) THEN runner ELSE '{}' END,'$.listeningAuthoringRevision') IS ${listeningAuthoringRevision}`;

export function isMeasuredListeningLease(job: Job) {
  if (job.kind !== 'plan' || job.assignment_protocol === 1 || !job.runner) return false;
  try { return JSON.parse(job.runner)?.listeningAuthoringRevision === listeningAuthoringRevision; }
  catch { return false; }
}

export function holdsListeningLease(job: Job) {
  return !measuredListeningAuthoring && ['queued','leased','prepared'].includes(job.status) && isMeasuredListeningLease(job);
}

export const listeningAuthoringHeldMessage = 'Bản soạn Nghe đang chờ phiên bản hỗ trợ. Đọc lại trạng thái công việc.';

export function assertListeningLeaseAvailable(job: Job) {
  if (holdsListeningLease(job)) throw new ApiError(409,listeningAuthoringHeldMessage);
}
