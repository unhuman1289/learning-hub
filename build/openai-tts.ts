import { planSourcesAllowedSql } from '../lib/knowledge/service.ts';
import type { EvidenceDb } from '../lib/evidence/submit.ts';
import { audioVariant } from '../lib/audio/hash.mjs';
import { ApiError } from '../lib/api-error.ts';
import { AudioStorageError, type uploadAudio } from '../lib/audio/upload.ts';
import { MAX_AUDIO_BYTES, MAX_PCM_WAV_BYTES, PCM_WAV_HEADER_BYTES, pcmWav, pcmWavBytes } from '../lib/audio/wav.ts';
import { aacDurationMs } from '../lib/audio/aac.ts';
import { legacySpeechRetired, OPENAI_REALTIME_SPEECH_MODEL, OPENAI_REALTIME_VOICE_PREFIX, OPENAI_SPEECH_MODEL, OPENAI_VOICE_PREFIX } from '../lib/audio/openai-voices.ts';
import { dialRealtimeTts, realtimeTts, RealtimeTranscriptTextMismatch } from './realtime-tts.ts';
import { containsContactDetails } from '../lib/automation/privacy.ts';
import { validateLessonPackage } from '../lib/lesson-v2/validate.ts';
import type { PlanContext, PlanResult } from '../lib/contracts/ai-common.ts';
import type { AudioSpec } from '../lib/contracts/lesson-package-v3.ts';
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

const speechLanguage: Record<AudioSpec['lang'],string> = {
  'de-DE':'German','en-US':'American English','zh-CN':'Mandarin Chinese','vi-VN':'Vietnamese',
};
const speechTurnHash = (audio:AudioSpec,line:AudioSpec['lines'][number],voice:string) =>
  sha256Hex(JSON.stringify(voice.startsWith(OPENAI_REALTIME_VOICE_PREFIX)
    ? [OPENAI_REALTIME_SPEECH_MODEL,audio.lang,audio.rate,voice,line.text,'pcm-wav-24000-v1']
    : [OPENAI_SPEECH_MODEL,audio.lang,audio.rate,voice,line.text,'aac']));

export async function speech(audio: AudioSpec, line: AudioSpec['lines'][number], voice: string, apiKey: string,
  fetcher: typeof fetch, signal: AbortSignal, location: Pick<AudioDiagnostic, 'path' | 'variant'>, db?: EvidenceDb, jobId?: string, maxPerJob = 12, leaseHash?: string) {
  const speechError = (code: string, httpStatus?: number, cause?: string) => new QueueAudioError({
    ...location, stage: 'speech_api', code, ...(httpStatus !== undefined ? { httpStatus } : {}),
  }, cause);
  const realtime = voice.startsWith(OPENAI_REALTIME_VOICE_PREFIX);
  if (realtime && (audio.lang!=='de-DE' && audio.lang!=='zh-CN' || audio.rate<0.25 || audio.rate>1.5))
    throw speechError('realtime_scope');
  if (!realtime && legacySpeechRetired()) throw speechError('speech_model_retired');
  if (db) {
    const hash = await speechTurnHash(audio,line,voice);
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
  if (realtime && (audio.lang==='de-DE' || audio.lang==='zh-CN')) {
    const turnSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    try {
      const socket = await dialRealtimeTts(apiKey,fetcher,turnSignal);
      if (turnSignal.aborted) { socket.close(); throw speechError('speech_timeout'); }
      const wav = await realtimeTts({
        text:line.text,voice:voice.slice(OPENAI_REALTIME_VOICE_PREFIX.length),locale:audio.lang,rate:audio.rate,
        signal:turnSignal,timeoutMs:45_000,dial:()=>socket,
      });
      return new Uint8Array(wav,PCM_WAV_HEADER_BYTES);
    } catch (error) {
      if (error instanceof QueueAudioError) throw error;
      const recoverable = error instanceof RealtimeTranscriptTextMismatch ||
        error instanceof Error && error.message === 'realtime_unavailable';
      throw speechError(turnSignal.aborted ? 'speech_timeout' : 'realtime_speech_failed', undefined,
        recoverable ? 'realtime_recoverable' : 'realtime_failed');
    }
  }
  let response;
  try {
    response = await fetcher('https://api.openai.com/v1/audio/speech', {
      method: 'POST', redirect: 'manual', signal,
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OPENAI_SPEECH_MODEL,
        voice: voice.slice(OPENAI_VOICE_PREFIX.length),
        input: line.text,
        instructions: 'Read the provided text verbatim in ' + speechLanguage[audio.lang] + ', with clear, natural pronunciation. Do not add words.',
        speed: audio.rate,
        response_format: 'aac',
      }),
    });
  } catch {
    throw speechError(signal.aborted ? 'speech_timeout' : 'speech_transport');
  }
  if (!response.ok) throw speechError('speech_http', response.status);
  if (!response.body) throw speechError('speech_body_missing', response.status);
  const reader = response.body.getReader();
  const data = new Uint8Array(MAX_AUDIO_BYTES);
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw speechError(signal.aborted ? 'speech_timeout' : 'speech_read_failed');
      });
      if (chunk.done) break;
      if (size + chunk.value.length > MAX_AUDIO_BYTES) {
        await reader.cancel().catch(() => {});
        throw new QueueAudioError({ ...location, stage: 'audio_format', code: 'aac_size_limit' });
      }
      data.set(chunk.value, size);
      size += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = data.slice(0, size);
  if (!aacDurationMs(bytes.buffer)) throw new QueueAudioError({ ...location, stage: 'audio_format', code: 'aac_invalid' });
  return bytes;
}

function recoverableSpeech(error: unknown): error is QueueAudioError {
  if (!(error instanceof QueueAudioError) || error.diagnostic.stage !== 'speech_api') return false;
  const { code, httpStatus } = error.diagnostic;
  return error.cause === 'realtime_recoverable' ||
    (error.cause === undefined && ['speech_timeout','speech_transport','speech_read_failed'].includes(code)) ||
    code === 'speech_http' && httpStatus !== undefined && (httpStatus === 429 || httpStatus >= 500);
}

type Upload = (req: Request, hash: string) => ReturnType<typeof uploadAudio>;

export async function uploadOpenAiPlanAudio(
  context: PlanContext, result: PlanResult, apiKey: string, upload: Upload,
  fetched: Set<string>, log: (entry: { variant: string; ms: number; count: number }) => void, fetcher = fetch, db?: EvidenceDb, jobId?: string, maxPerJob = 12,
  checkPlan?: () => Promise<void>, bucket?: Pick<R2Bucket,'head'>, leaseHash?: string,
) {
  const drafts = [
    ...result.subjects.flatMap((entry, index) => (['primaryLesson', 'reviewSet'] as const)
      .map(field => ({ lesson: entry[field], subjectId: entry.subjectId, path: `/subjects/${index}/${field}` }))),
    ...result.explorations.map((entry, index) => ({ ...entry, path: `/explorations/${index}/lesson` })),
    ...(result.languagePlan?.assignments ?? []).flatMap((entry,index)=>entry.type==='reader'
      ? [{lesson:entry.lesson,subjectId:result.languagePlan!.subjectId,path:`/languagePlan/assignments/${index}/lesson`,skill:entry.skill}]
      : []),
  ];
  const audios: { audio: AudioSpec; path: string }[] = [];
  for (const draft of drafts) {
    const {lesson,subjectId,path} = draft;
    const lane = 'skill' in draft ? draft.skill : null;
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
      if (item.audio.lang !== locale || !context.tts?.voices[item.audio.lang])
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
    for (const [index, item] of lesson.items.entries()) if (item.audio) audios.push({ audio: item.audio, path: `${path}/items/${index}/audio` });
  }
  const variants = await Promise.all((['f','m'] as const).map(async variant=>{
    const pending = new Map<string, { audio: AudioSpec; voices: string[]; path: string }>();
    for (const { audio, path } of audios) {
      const pair = context.tts?.voices[audio.lang];
      if (!pair) continue;
      const { hash, voices } = await audioVariant(audio, pair, variant);
      if (fetched.has(hash) || pending.has(hash)) continue;
      if (result.languagePlan && db && bucket) {
        const cached = await db.prepare('SELECT r2_key,bytes FROM audio_assets WHERE hash=?')
          .bind(hash).first<{r2_key:string;bytes:number}>();
        if (cached && (await bucket.head(cached.r2_key))?.size === cached.bytes) {
          fetched.add(hash);
          continue;
        }
      }
      pending.set(hash, { audio, voices, path });
    }
    const turns = [...pending].flatMap(([hash, { audio, voices, path }]) =>
      audio.lines.map((line, index) => ({ hash, audio, line, path: `${path}/lines/${index}/text`, voice: voices[line.speaker === 'a' ? 0 : 1] })));
    return {variant,pending,turns};
  }));
  let canRepairAudioOmission = false;
  if (result.languagePlan && db) {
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
      return [{path:'/languagePlan/assignments',code:'speech_job_limit',
        message:'Không đủ lượt tạo hai giọng. Rút ngắn hội thoại hoặc bỏ bài Nghe trong lượt này.'}];
    canRepairAudioOmission = !!context.languagePlan && job.can_repair === 1;
  }
  for (const {variant,pending,turns} of variants) {
    if (!pending.size) continue;
    const start = Date.now();
    const legacySignal = AbortSignal.timeout(18_000);
    const realtimeSignal = AbortSignal.timeout(90_000);
    const clips = new Map<string, Uint8Array[]>();
    for (let offset = 0; offset < turns.length; offset += 4) {
      await checkPlan?.();
      const group = turns.slice(offset, offset + 4);
      const requests = group.map(({ audio, line, voice, path }) =>
        speech(audio, line, voice, apiKey, fetcher, voice.startsWith(OPENAI_REALTIME_VOICE_PREFIX) ? realtimeSignal : legacySignal,
          { path, variant }, db, jobId, maxPerJob, leaseHash));
      // Wait for this batch's reservations and failures before allowing omission.
      // A transport failure must not mask a concurrent budget or validation failure.
      const bytes = canRepairAudioOmission ? await Promise.allSettled(requests).then(results => {
        const failures = results.filter(entry => entry.status === 'rejected');
        const blocking = failures.find(entry => !recoverableSpeech(entry.reason));
        if (blocking) throw blocking.reason;
        if (failures.length) {
          const error = failures[0].reason;
          error.optionalListeningRecoverable = true;
          throw error;
        }
        return results.map(entry => (entry as PromiseFulfilledResult<Uint8Array>).value);
      }) : await Promise.all(requests);
      group.forEach(({ hash, voice, path }, index) => {
        const pieces = clips.get(hash) ?? [];
        pieces.push(bytes[index]);
        if (voice.startsWith(OPENAI_REALTIME_VOICE_PREFIX) && pcmWavBytes(pieces) > MAX_PCM_WAV_BYTES)
          throw new QueueAudioError({stage:'audio_format',code:'wav_invalid',path,variant});
        clips.set(hash, pieces);
      });
    }
    log({ variant, ms: Date.now() - start, count: pending.size });
    for (const [hash, { audio, path, voices }] of pending) {
      const pieces = clips.get(hash)!;
      const realtime = voices[0].startsWith(OPENAI_REALTIME_VOICE_PREFIX);
      let bytes: Uint8Array<ArrayBuffer>;
      if (realtime) {
        try { bytes = new Uint8Array(pcmWav(pieces)); }
        catch { throw new QueueAudioError({stage:'audio_format',code:'wav_invalid',path,variant}); }
      } else {
        const length = pieces.reduce((sum, piece) => sum + piece.length, 0);
        if (length > MAX_AUDIO_BYTES) throw new QueueAudioError({ stage: 'audio_format', code: 'aac_size_limit', path, variant });
        bytes = new Uint8Array(length);
        let offset = 0;
        for (const piece of pieces) { bytes.set(piece, offset); offset += piece.length; }
        if (!aacDurationMs(bytes.buffer)) throw new QueueAudioError({ stage: 'audio_format', code: 'aac_invalid', path, variant });
      }
      const encoded = new TextEncoder().encode(JSON.stringify({ audio, variant }));
      const spec = btoa(String.fromCharCode(...encoded));
      const request = new Request('https://queue.internal/audio', {
        method: 'PUT', body: bytes,
        headers: { 'Content-Type': realtime ? 'audio/wav' : 'audio/aac', 'X-Audio-Spec': spec },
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
