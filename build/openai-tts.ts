import {audioObjectKey,lessonAudioVariant,plannedAudioLessonId} from '../lib/audio/lesson-key.mjs';
import {allowedAudioTarget,audioTarget,planAudioPackages,type AudioTarget} from '../lib/audio/lesson-destination.ts';
import { planSourcesAllowedSql } from '../lib/knowledge/service.ts';
import type { EvidenceDb } from '../lib/evidence/submit.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { ApiError } from '../lib/api-error.ts';
import { AudioStorageError, type uploadAudio } from '../lib/audio/upload.ts';
import { MAX_PCM_WAV_DURATION_MS, MAX_PCM_WAV_BYTES, PCM_WAV_HEADER_BYTES, pcmWav, pcmWavBytes } from '../lib/audio/wav.ts';
import { confirmedAudioAsset } from '../lib/audio/lesson.ts';
import type { AudioReadBucket } from '../lib/audio/content-receipt.ts';
import { confirmedOriginalListeningVoice } from '../lib/audio/listening-original-voices.ts';
import { OPENAI_REALTIME_SPEECH_MODEL, OPENAI_REALTIME_VOICE_PREFIX, realtimeSynthesisPair, realtimeSynthesisVoice } from '../lib/audio/openai-voices.ts';
import { dialRealtimeTts, realtimeTts, RealtimeTranscriptTextMismatch, RealtimeUpgradeError } from './realtime-tts.ts';
import { containsContactDetails } from '../lib/automation/privacy.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import type { PlanContext, PlanResult } from '../lib/contracts/ai-common.ts';
import { exceedsLegacyListeningLimit, type AudioSpec } from '../lib/contracts/lesson-package-v3.ts';
import { sha256Hex } from '../lib/hash.ts';
import { openAiCallLimitSql } from '../lib/subjects/intent.ts';

export function speechJobLimit(value: string | undefined): number {
  if (value === undefined) return 12;
  if (!/^[1-9]\d{0,5}$/.test(value)) throw new Error('OPENAI_SPEECH_MAX_PER_JOB must be a positive integer.');
  return Number(value);
}

type AudioDiagnostic = {
  stage: 'lesson_validation' | 'speech_api' | 'audio_format' | 'r2' | 'asset_metadata' | 'audio_upload';
  code: string;
  path: string;
  variant?: 'f' | 'm';
  httpStatus?: number;
};

export class QueueAudioError extends Error {
  readonly diagnostic: AudioDiagnostic;
  optionalListeningRecoverable = false;
  constructor(diagnostic: AudioDiagnostic, cause?: string) {
    super(diagnostic.code, {cause});
    this.diagnostic = diagnostic;
  }
}

const speechTurnHash = (audio:AudioSpec,line:AudioSpec['lines'][number],voice:string) =>
  sha256Hex(JSON.stringify([OPENAI_REALTIME_SPEECH_MODEL,audio.lang,audio.rate,voice,line.text,'pcm-wav-24000-v1']));

export async function speech(audio: AudioSpec, line: AudioSpec['lines'][number], voice: string, apiKey: string,
  fetcher: typeof fetch, signal: AbortSignal, location: Pick<AudioDiagnostic, 'path' | 'variant'>, db?: EvidenceDb, jobId?: string, maxPerJob = 12, leaseHash?: string) {
  const speechError = (code: string, httpStatus?: number, cause?: string) => new QueueAudioError({
    ...location, stage: 'speech_api', code, ...(httpStatus !== undefined ? { httpStatus } : {}),
  }, cause);
  const synthesisVoice = realtimeSynthesisVoice(voice);
  if (!synthesisVoice || !Number.isFinite(audio.rate) || audio.rate<0.25 || audio.rate>1.5)
    throw speechError('realtime_scope');
  const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
  if (turnSignal.aborted) throw speechError('speech_timeout');
  if (db) {
    const hash = await speechTurnHash(audio,line,synthesisVoice);
    await db.prepare('INSERT OR IGNORE INTO ai_speech_calls(hash,openai_calls) VALUES(?,0)').bind(hash).run();
    const leaseGuard = `id=? AND status='leased' AND lease_token_sha256=? AND context_snapshot IS NOT NULL AND apply_token IS NULL
      AND NOT EXISTS(SELECT 1 FROM prepared_daily_plans WHERE job_id=ai_jobs.id)
      AND lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND (SELECT seq FROM knowledge_versions WHERE status='active') IS
        CASE WHEN json_type(context_snapshot,'$.speechSourceVersion') IS NULL
          THEN json_extract(context_snapshot,'$.knowledge.versionSeq')
          ELSE json_extract(context_snapshot,'$.speechSourceVersion') END
      AND (${planSourcesAllowedSql})
      AND NOT EXISTS(SELECT 1 FROM ai_subject_controls WHERE subject_id=ai_jobs.subject_id AND tts_enabled=0)`;
    // Both reservations see the same lease and active source version. Also
    // respect the goal-writer trigger, which can ignore the first UPDATE.
    const [reserved,count] = await db.batch([
      db.prepare(`UPDATE ai_jobs SET speech_calls=speech_calls+1
        WHERE ${leaseGuard} AND speech_calls<?
          AND EXISTS(SELECT 1 FROM ai_speech_calls WHERE hash=? AND openai_calls<2)`)
        .bind(jobId,leaseHash ?? null,maxPerJob,hash),
      db.prepare(`UPDATE ai_speech_calls SET openai_calls=openai_calls+1
        WHERE hash=? AND openai_calls<2 AND changes()=1 AND EXISTS(SELECT 1 FROM ai_jobs WHERE ${leaseGuard})`)
        .bind(hash,jobId,leaseHash ?? null),
    ]) as {meta:{changes?:number}}[];
    if (!reserved.meta.changes) throw speechError('speech_job_limit');
    if (!count.meta.changes) throw speechError('speech_call_limit');
  }
  if (turnSignal.aborted) throw speechError('speech_timeout');
  try {
    const socket = await dialRealtimeTts(apiKey,fetcher,turnSignal);
    if (turnSignal.aborted) { socket.close(); throw speechError('speech_timeout'); }
    const wav = await realtimeTts({
      text:line.text,voice:synthesisVoice.slice(OPENAI_REALTIME_VOICE_PREFIX.length),locale:audio.lang,rate:audio.rate,
      signal:turnSignal,timeoutMs:45_000,dial:()=>socket,
    });
    return new Uint8Array(wav,PCM_WAV_HEADER_BYTES);
  } catch (error) {
    if (error instanceof QueueAudioError) throw error;
    const recoverable = error instanceof RealtimeTranscriptTextMismatch ||
      error instanceof Error && error.message === 'realtime_unavailable';
    throw speechError(turnSignal.aborted ? 'speech_timeout' : 'realtime_speech_failed',
      error instanceof RealtimeUpgradeError ? error.status : undefined,
      recoverable ? 'realtime_recoverable' : 'realtime_failed');
  }
}

function recoverableSpeech(error: unknown, standard: boolean): error is QueueAudioError {
  return error instanceof QueueAudioError && error.diagnostic.stage === 'speech_api' &&
    (error.cause === 'realtime_recoverable' || standard && error.diagnostic.code === 'speech_timeout');
}

type Upload = (req: Request, hash: string) => ReturnType<typeof uploadAudio>;
const realtimeVariantTimeoutMs = 90_000;

export async function uploadOpenAiPlanAudio(
  context: PlanContext, result: PlanResult, apiKey: string, synthesisDeadline: number, upload: Upload,
  fetched: Set<string>, log: (entry: { variant: string; ms: number; count: number }) => void, fetcher = fetch, db?: EvidenceDb, jobId?: string, maxPerJob = 12,
  checkPlan?: () => Promise<void>, bucket?: AudioReadBucket, leaseHash?: string, markExtended?: () => Promise<void>,
) {
  const drafts=planAudioPackages(result);
  const audios: {audio:AudioSpec;path:string;lessonId?:string;target?:AudioTarget}[]=[];
  for (const draft of drafts) {
    const {lesson,subjectId,path,skill:lane} = draft;
    if (!lesson?.items.some(item => item.audio)) continue;
    const locale = lane ? context.languagePlan?.listeningLocale : 'de-DE';
    if (lane ? lane!=='listen' || !locale : !context.adaptive?.listening?.max)
      return [{ path: path + '/items', code: 'listening_count', message: 'Hub không cấp câu nghe cho bài này.' }];
    const subject = context.subjects.find(subject => subject.subjectId === subjectId);
    const contentError = (field: string, code: string) => new QueueAudioError({
      path: path + field, code, stage: 'lesson_validation',
    });
    if (!subject || subject.sensitivity !== 'normal') throw contentError('', 'tts_subject_scope');
    for (const [index, item] of lesson.items.entries()) {
      if (!item.audio) continue;
      if (item.audio.lang !== locale || !context.tts?.languages.includes(item.audio.lang) || !context.tts.voices[item.audio.lang])
        throw contentError(`/items/${index}/audio/lang`, 'tts_language_scope');
      if (containsContactDetails(item.audio.lines.map(line => line.text).join('\n')))
        throw contentError(`/items/${index}/audio/lines`, 'privacy');
    }
    const validated = validateLessonPackage(lesson, {
      adaptive: true, aiSizes: true, listening: lane ? {min:1,max:4} : context.adaptive?.listening,
      listeningLocale: lane ? locale ?? undefined : undefined, frameworkKey: subject.framework?.key,
      minDifficulty: context.adaptive?.difficulty?.min, maxDifficulty: context.adaptive?.difficulty?.max ?? subject.limits.maxDifficulty,
      itemKinds: subject.limits.itemKinds, sensitivity: subject.sensitivity, subjectTitle: subject.title,
    });
    if (!validated.lesson) return validated.issues.map(issue => ({ ...issue, path: path + issue.path }));
    const target=context.audioLessonKeys?audioTarget.parse(draft.target):undefined;
    if(target&&!allowedAudioTarget(context,target))throw contentError('/items','tts_lesson_scope');
    const lessonId=target&&await plannedAudioLessonId(context.jobId,target);
    for(const [index,item] of lesson.items.entries())if(item.audio)
      audios.push({audio:item.audio,path:`${path}/items/${index}/audio`,lessonId,target});
  }
  const extended = audios.find(({audio})=>exceedsLegacyListeningLimit(audio));
  if (extended) {
    if (!markExtended)
      throw new QueueAudioError({stage:'lesson_validation',code:'listening_authoring_unavailable',path:extended.path});
    await markExtended();
  }
  const variants = await Promise.all((['f','m'] as const).map(async variant=>{
    const pending = new Map<string, { audio: AudioSpec; voices: string[]; path: string; standard: boolean; target?:AudioTarget }>();
    for (const { audio, path,lessonId,target } of audios) {
      const pair = context.tts?.voices[audio.lang];
      if (!pair) continue;
      const synthesisPair = realtimeSynthesisPair(pair);
      if (!synthesisPair) throw new QueueAudioError({stage:'lesson_validation',code:'tts_voice_scope',path,variant});
      const standard = synthesisPair.f !== pair.f || synthesisPair.m !== pair.m;
      const scoped=(p:typeof synthesisPair)=>lessonId?lessonAudioVariant(lessonId,audio,p,variant):audioVariant(audio,p,variant);
      const { hash, voices } = await scoped(synthesisPair);
      if (fetched.has(hash) || pending.has(hash)) continue;
      if (db && bucket) {
        const long = exceedsLegacyListeningLimit(audio);
        const admitted = standard && !long ? await scoped(pair) : null;
        const stored = long ? await confirmedOriginalListeningVoice(db,bucket,hash,variant,lessonId)
          : (admitted && await confirmedAudioAsset(db,bucket,admitted.hash,lessonId)) || await confirmedAudioAsset(db,bucket,hash,lessonId);
        if ((long||lessonId) && !stored && (await db.prepare('SELECT 1 FROM audio_assets WHERE hash=?').bind(hash).first() ||
            await bucket.head(audioObjectKey(hash,'audio/wav',lessonId))))
          throw new QueueAudioError({stage:'r2',code:'listening_generation_unconfirmed',path,variant});
        if (stored) {
          fetched.add(hash);
          continue;
        }
      }
      pending.set(hash, { audio, voices, path, standard,target });
    }
    const turns = [...pending].flatMap(([hash, { audio, voices, path, standard }]) =>
      audio.lines.map((line, index) => ({ hash, audio, line, path: `${path}/lines/${index}/text`, voice: voices[line.speaker === 'a' ? 0 : 1], standard })));
    return {variant,pending,turns};
  }));
  // Approximate only for new synthesis. Keep the actual PCM ceiling authoritative.
  for (const {pending} of variants) for (const {audio,path} of pending.values()) {
    if (!exceedsLegacyListeningLimit(audio)) continue;
    const msPerCharacter = audio.lang === 'zh-CN' ? 180 : 70;
    const characters = audio.lines.reduce((sum,line)=>sum+Array.from(line.text).length,0);
    if (characters * msPerCharacter / audio.rate > MAX_PCM_WAV_DURATION_MS)
      return [{path:path+'/lines',code:'size_limit',message:'Rút ngắn hội thoại để bản thu dưới 120 giây.'}];
  }
  let canRepairAudioOmission = false;
  if ((result.languagePlan || extended || context.audioLessonKeys) && db) {
    const allTurns = variants.flatMap(group=>group.turns);
    const hashes = await Promise.all(allTurns.map(({audio,line,voice})=>speechTurnHash(audio,line,voice)));
    const job = await db.prepare(`SELECT speech_calls, openai_calls<${openAiCallLimitSql('ai_jobs')} AS can_repair
      FROM ai_jobs WHERE id=?`).bind(jobId).first<{speech_calls:number;can_repair:number}>();
    const {results:existing=[]} = hashes.length ? await db.prepare(`SELECT hash,openai_calls FROM ai_speech_calls
      WHERE hash IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(hashes)).all<{hash:string;openai_calls:number}>() : {};
    const counts = new Map(existing.map(row=>[row.hash,row.openai_calls]));
    const callBudgetExceeded = hashes.some(hash=>{
      const count = (counts.get(hash) ?? 0)+1;
      counts.set(hash,count);
      return count>2;
    });
    if (!job || job.speech_calls+allTurns.length>maxPerJob || callBudgetExceeded)
      return [{path:result.languagePlan ? '/languagePlan/assignments' : extended?.path ?? audios[0]?.path ?? '/',code:'speech_job_limit',
        message:'Không đủ lượt tạo hai giọng. Rút ngắn hội thoại hoặc bỏ bài Nghe trong lượt này.'}];
    canRepairAudioOmission = !!result.languagePlan && !!context.languagePlan && job.can_repair === 1;
  }
  for (const {variant,pending,turns} of variants) {
    if (!pending.size) continue;
    const start = Date.now();
    const remaining = () => synthesisDeadline - Date.now();
    const persistenceReserve = () => new QueueAudioError({
      stage:'speech_api', code:'speech_persistence_reserve', path:turns[0].path, variant,
    });
    const windowMs = Math.min(realtimeVariantTimeoutMs, remaining());
    if (!Number.isFinite(windowMs) || windowMs <= 0) throw persistenceReserve();
    const variantSignal = AbortSignal.timeout(windowMs);
    const clips = new Map<string, Uint8Array[]>();
    for (let offset = 0; offset < turns.length; offset += 4) {
      await checkPlan?.();
      if (remaining() <= 0) throw persistenceReserve();
      const group = turns.slice(offset, offset + 4);
      const requests = group.map(({ audio, line, voice, path }) =>
        speech(audio, line, voice, apiKey, fetcher, variantSignal,
          { path, variant }, db, jobId, maxPerJob, leaseHash));
      // Wait for this batch's reservations and failures before allowing omission.
      // A transport failure must not mask a concurrent budget or validation failure.
      const results = await Promise.allSettled(requests);
      const failures = results.flatMap((entry, index) => entry.status === 'rejected'
        ? [{ error: entry.reason, standard: group[index].standard }] : []);
      if (failures.length) {
        const failure = failures.find(({error, standard}) => !recoverableSpeech(error, standard));
        if (failure) throw failure.error;
        if (remaining() <= 0) throw persistenceReserve();
        const error = failures[0].error as QueueAudioError;
        error.optionalListeningRecoverable = canRepairAudioOmission;
        throw error;
      }
      const bytes = results.map(entry => (entry as PromiseFulfilledResult<Uint8Array>).value);
      group.forEach(({ hash, path }, index) => {
        const pieces = clips.get(hash) ?? [];
        pieces.push(bytes[index]);
        if (pcmWavBytes(pieces) > MAX_PCM_WAV_BYTES)
          throw new QueueAudioError({stage:'audio_format',code:'wav_invalid',path,variant});
        clips.set(hash, pieces);
      });
    }
    log({ variant, ms: Date.now() - start, count: pending.size });
    for (const [hash, { audio, path,target }] of pending) {
      const pieces = clips.get(hash)!;
      let bytes: Uint8Array<ArrayBuffer>;
      try { bytes = new Uint8Array(pcmWav(pieces)); }
      catch { throw new QueueAudioError({stage:'audio_format',code:'wav_invalid',path,variant}); }
      const encoded = new TextEncoder().encode(JSON.stringify({ audio, variant,...(target?{target}:{}) }));
      const spec = btoa(String.fromCharCode(...encoded));
      const request = new Request('https://queue.internal/audio', {
        method: 'PUT', body: bytes,
        headers: { 'Content-Type': 'audio/wav', 'X-Audio-Spec': spec },
      });
      try {
        await upload(request, hash);
      } catch (error) {
        const httpStatus = error instanceof ApiError ? error.status : undefined;
        const details = error instanceof AudioStorageError
          ? { stage: error.code === 'audio_asset_write_failed' ? 'asset_metadata' as const : 'r2' as const, code: error.code }
          : httpStatus === 413 || httpStatus === 415
            ? { stage: 'audio_format' as const, code: httpStatus === 413 ? 'upload_size_limit' : 'upload_media_invalid' }
            : { stage: 'audio_upload' as const, code: 'audio_upload_rejected' };
        throw new QueueAudioError({ ...details, path, variant, httpStatus });
      }
      fetched.add(hash);
    }
  }
  return [];
}
