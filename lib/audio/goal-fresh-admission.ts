import {supplementalGoalAudioSql} from '../ai-jobs/source-authority.ts';
import {berlinDay} from '../daily-policy.ts';
import {openAiLeaseClientId} from '../ai-jobs/assessment-recovery.ts';
import type {Job} from '../ai-jobs/context/common.ts';
import type {EvidenceDb} from '../evidence/submit.ts';
import type {freshGoalRecipe} from './goal-fresh-versions.ts';

export const freshGoalSpeechTurns=8;
type Recipe=NonNullable<Awaited<ReturnType<typeof freshGoalRecipe>>>;
type LiveGoalAuthority={sql:string;bindings:unknown[]};
type NativeSpeechPolicy={enabled:boolean;providerPermit:boolean;maxPerJob:number};

function ready(policy:NativeSpeechPolicy,job:Job,recipe:Recipe){
  return policy.enabled===true&&policy.providerPermit===true&&Number.isSafeInteger(policy.maxPerJob)&&
    policy.maxPerJob>=freshGoalSpeechTurns&&job.lease_client_id===openAiLeaseClientId&&
    !!job.lease_token_sha256&&!!job.context_hash&&!!job.subject_id&&recipe.audio.lines.length===4&&
    recipe.variants.length===2;
}

/** Internal only. The caller constructs `authority` from existing current Goal
 * permission, source, revocation and deadline checks. Never pass model or
 * request input as SQL. No provider or R2 invocation in this module. */
export async function reserveFreshGoalAudio(db:EvidenceDb,policy:NativeSpeechPolicy,job:Job,recipe:Recipe,
    authority:LiveGoalAuthority,now=new Date()){
  if(!ready(policy,job,recipe))return false;
  const admitted=await db.prepare(`INSERT INTO goal_fresh_audio_admissions
    (job_id,learner_id,subject_id,lesson_id,day,context_hash,lease_hash,script_hash,speech_before,speech_limit,reserved_at)
    SELECT id,learner_id,subject_id,?,?,context_hash,lease_token_sha256,?,speech_calls,?,?
    FROM ai_jobs WHERE id=? AND context_hash=? AND lease_token_sha256=? AND speech_calls+8<=? AND (${authority.sql})
    ON CONFLICT DO NOTHING`).bind(recipe.lessonId,berlinDay(now),recipe.entry.sha256,policy.maxPerJob,now.toISOString(),
      job.id,job.context_hash,job.lease_token_sha256,policy.maxPerJob,...authority.bindings).run();
  return admitted.meta.changes===1;
}

/** One durable permit for a known variant/turn. Fail closed after a lost
 * acknowledgement, even if the vendor socket did not actually receive text. */
export async function markFreshGoalSpeechAttempt(db:EvidenceDb,policy:NativeSpeechPolicy,job:Job,recipe:Recipe,
    ordinal:number,authority:LiveGoalAuthority,now=new Date()){
  if(!ready(policy,job,recipe)||!Number.isInteger(ordinal)||ordinal<0||ordinal>=freshGoalSpeechTurns)return false;
  const marked=await db.prepare(`INSERT INTO goal_fresh_audio_attempts(job_id,ordinal)
    SELECT id,? FROM ai_jobs
    WHERE id=? AND status='leased' AND lease_client_id=? AND context_hash=? AND lease_token_sha256=? AND apply_token IS NULL
      AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND NOT EXISTS(SELECT 1 FROM backup_events b WHERE b.created_by='system:fresh-goal-restore-fence'
        AND b.created_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','-26 hours'))
      AND EXISTS(SELECT 1 FROM goal_fresh_audio_admissions a WHERE a.job_id=ai_jobs.id
        AND a.day=? AND a.learner_id=ai_jobs.learner_id AND a.subject_id=ai_jobs.subject_id AND a.lesson_id=?
        AND a.script_hash=? AND a.context_hash=ai_jobs.context_hash AND a.lease_hash=ai_jobs.lease_token_sha256
        AND a.speech_before+8=ai_jobs.speech_calls AND ai_jobs.speech_calls<=?)
      AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE p.job_id=ai_jobs.id)
      AND EXISTS(SELECT 1 FROM subjects s JOIN user u ON u.id=s.learner_id
        LEFT JOIN learner_settings ls ON ls.user_id=s.learner_id
        LEFT JOIN ai_subject_controls c ON c.subject_id=s.id
        WHERE s.id=ai_jobs.subject_id AND s.learner_id=ai_jobs.learner_id AND s.status='active'
          AND s.sensitivity='normal' AND s.system_kind IS NOT 'explore' AND coalesce(c.tts_enabled,1)=1
          AND s.revision=json_extract(ai_jobs.context_snapshot,'$.goalAssignment.listen.basis.subjectRevision')
          AND u.status='active' AND ls.role='adult' AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=s.learner_id)
          AND ${supplementalGoalAudioSql('ai_jobs','s')})
      AND (ai_jobs.purpose='daily' OR EXISTS(SELECT 1 FROM learner_requests r WHERE r.id=ai_jobs.ref_id AND r.job_id=ai_jobs.id
        AND r.learner_id=ai_jobs.learner_id AND r.subject_id=ai_jobs.subject_id AND r.kind='extra_practice' AND r.status IN ('queued','in_job')))
      AND (${authority.sql})
    ON CONFLICT DO NOTHING`).bind(ordinal,job.id,openAiLeaseClientId,job.context_hash,job.lease_token_sha256,
      berlinDay(now),recipe.lessonId,recipe.entry.sha256,policy.maxPerJob,...authority.bindings).run();
  return marked.meta.changes===1;
}
