import type { EvidenceDb } from '../evidence/submit.ts';
import { jobGapStatements } from '../knowledge/service.ts';
import type { Job } from './context/common.ts';
import { effectiveSourceScopeSql, NotebookSourceHold } from './source-authority.ts';

/** Record a completed check with no lesson. Every write is tied to this lease. */
export async function holdNotebookPlan(db: EvidenceDb, job: Job, hold: NotebookSourceHold, now: Date) {
  const tokenHash = job.lease_token_sha256!;
  const stamp = now.toISOString();
  const gaps = await jobGapStatements(db,{...job,subject_id:hold.subjectId},[
    {question:hold.message,why:'Lượt soạn giới hạn trong tài liệu đã gắn với sổ.',priority:'normal',notebookOnly:true},
  ],tokenHash,true);
  const outcome = JSON.stringify({reason:'notebook_source_hold',sourceVersion:hold.versionSeq,subjects:[
    {subjectId:hold.subjectId,status:'no_action',lessonIds:[],reason:hold.message},
  ]});
  // Keep the lease hash within the batch as the gate for the request and gap.
  // Goal jobs only permit apply_token once an actual writer context exists.
  const gate = "EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND status='cancelled' AND lease_token_sha256=?)";
  const result = await db.batch([
    db.prepare(`UPDATE ai_jobs SET status='cancelled',error=?,outcome=?,finished_at=?,updated_at=?,lease_count=lease_count-1
      WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL
      AND (SELECT seq FROM knowledge_versions WHERE status='active') IS ?
      AND EXISTS(
        SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=ai_jobs.learner_id AND s.status IN ('setup','active')
          AND ${effectiveSourceScopeSql('ai_jobs','s')}='notebook')`)
      .bind(hold.message,outcome,stamp,stamp,job.id,tokenHash,hold.versionSeq,hold.subjectId),
    db.prepare(`UPDATE learner_requests SET status='declined',response_note=?,processed_at=?
      WHERE id=? AND learner_id=? AND subject_id=? AND status IN ('queued','in_job') AND ${gate}`)
      .bind(hold.message,stamp,job.purpose==='request' ? job.ref_id : null,job.learner_id,hold.subjectId,job.id,tokenHash),
    ...gaps,
    db.prepare(`UPDATE ai_jobs SET lease_token_sha256=NULL,lease_expires_at=NULL
      WHERE id=? AND status='cancelled' AND lease_token_sha256=?`).bind(job.id,tokenHash),
  ]) as {meta:{changes?:number}}[];
  if (!result[0]?.meta.changes) {
    await db.prepare(`UPDATE ai_jobs SET status='queued',lease_count=lease_count-1,lease_token_sha256=NULL,lease_expires_at=NULL,updated_at=?
      WHERE id=? AND status='leased' AND lease_token_sha256=? AND apply_token IS NULL`)
      .bind(stamp,job.id,tokenHash).run();
  }
  return !!result[0]?.meta.changes;
}
