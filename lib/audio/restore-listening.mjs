import {audioObjectKey,lessonAudioVariantInput} from './lesson-key.mjs';
import { createHash } from 'node:crypto';
import { openAiLeaseClientId } from '../ai-jobs/assessment-recovery.ts';
import { canonical } from '../ai-jobs/context/common.ts';
import { goalListenEntry, goalListenSnapshot } from '../contracts/goal-assignment.ts';
import { exceedsLegacyListeningLimit, lessonPackageV3 } from '../contracts/lesson-package-v3.ts';
import { goalListenAssetVoices, parseGoalListenManifest } from './goal-listen-assets.ts';
import { AUDIO_HASH, audioVariantInput } from './hash.mjs';
import { realtimeSynthesisPair } from './openai-voices.ts';
import { isMeasuredListeningLease } from './listening-authoring.ts';
import {historyOnlyLongVoice} from './scoped-long-custody.ts';
import { pcmWavDurationMs, MAX_PCM_WAV_BYTES } from './wav.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = () => Error('Export has invalid sealed listening audio');

function matchesVariant(asset, spec, pair, variant,lessonId) {
  const legacy = audioVariantInput(spec,pair,variant);
  const {voices,input}=lessonId?lessonAudioVariantInput(lessonId,spec,pair,variant):legacy;
  const mime = legacy.input.endsWith('|pcm-wav-24000-v1') ? 'audio/wav' : legacy.input.endsWith('|aac-adts-v1') ? 'audio/aac' : 'audio/mp4';
  return asset.hash === digest(input) && asset.r2_key === audioObjectKey(asset.hash,mime,lessonId) &&
    asset.lang === spec.lang && asset.rate === spec.rate &&
    Number.isSafeInteger(asset.bytes) && asset.bytes > 0 &&
    Number.isSafeInteger(asset.duration_ms) && asset.duration_ms > 0 &&
    canonical(JSON.parse(asset.voices)) === canonical(voices);
}

// Detect the unsealed legacy projection without assuming it already passed
// the stored package schema. Malformed extended scripts fail verification.
function hasExtendedStoredAudio(audio) {
  return Array.isArray(audio?.lines) && exceedsLegacyListeningLimit({
    lines:audio.lines.filter(line=>typeof line?.text==='string'),
  });
}

function approvedGoal(context, manifests) {
  const parsed = goalListenSnapshot.safeParse(context.goalAssignment?.listen);
  if (!parsed.success) return;
  const listen = parsed.data;
  const entry = goalListenEntry(listen);
  const bytes = entry && manifests.get(listen.renderManifestSha256)?.entries.get(entry.id);
  if (!entry || !bytes || listen.entryDigest !== digest(canonical(entry.audio)) ||
      canonical(listen.byteDigests) !== canonical(bytes)) return;
  return { entry, bytes };
}

function checkObject(readObject, asset, expected, requireWav) {
  if (typeof readObject !== 'function' || asset.bytes > MAX_PCM_WAV_BYTES) return false;
  const bytes = readObject(asset.r2_key, asset.bytes);
  return bytes instanceof Uint8Array && bytes.byteLength === asset.bytes && digest(bytes) === expected &&
    (!requireWav || pcmWavDurationMs(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)) === asset.duration_ms);
}

function decoded(value) {
  try { return JSON.parse(value); }
  catch { return null; }
}

function audioParts(audio) {
  const { hashF, hashM, durationMs, ...spec } = audio ?? {};
  return { hashF, hashM, durationMs, spec };
}

function deliveredBy(job,lesson) {
  const outcome = decoded(job.outcome);
  if (!AUDIO_HASH.test(job.result_hash)) return false;
  return (lesson.slot==='extra' && Array.isArray(outcome?.extraLessonIds) && outcome.extraLessonIds.includes(lesson.id)) ||
    (Array.isArray(outcome?.subjects) && outcome.subjects.some(subject=>
      subject?.subjectId===lesson.subject_id && subject.status==='applied' &&
      Array.isArray(subject.lessonIds) && subject.lessonIds.includes(lesson.id)));
}

/** Verify restored audio against the issued lease, never against voices supplied by the asset rows. */
export function verifyListeningAudio(tables, lessons, {
  goalAudioManifest, readGoalAudio, readListeningAudio, trustedAudioDigests, trustedSnapshot = false,trustedRetiredHistory=false,
} = {}) {
  const jobs = new Map((tables.ai_jobs ?? []).map(job => [job.id, job]));
  const subjectOwners = new Map((tables.subjects ?? []).map(subject=>[subject.id,subject.learner_id]));
  const rows = new Map();
  for (const row of tables.lesson_items ?? []) {
    const items = rows.get(row.lesson_id) ?? new Map();
    items.set(row.item_id,row);
    rows.set(row.lesson_id,items);
  }
  let manifests;
  const assets = new Map((tables.audio_assets ?? []).map(asset => [asset.hash, asset]));
  const receipts = new Map((tables.audio_asset_digests ?? []).map(row=>[row.hash,row.byte_sha256]));
  const scopedVersions=new Map((tables.scoped_audio_versions??[]).map(row=>[row.hash,row]));
  if(scopedVersions.size!==(tables.scoped_audio_versions??[]).length)throw invalid();
  for(const [hash,voice] of scopedVersions){
    const asset=assets.get(hash);
    if(!asset||!AUDIO_HASH.test(hash)||typeof voice.object_version!=='string'||!voice.object_version||
       voice.object_key!==asset.r2_key||voice.bytes!==asset.bytes||voice.origin_job_id!==asset.created_job_id||
       voice.byte_sha256!==receipts.get(hash)||!AUDIO_HASH.test(voice.byte_sha256)||!['f','m'].includes(voice.voice_role)||
       !['audio/wav','audio/aac','audio/mp4'].some(mime=>audioObjectKey(hash,mime,voice.lesson_id)===voice.object_key))
      throw invalid();
  }

  const claims=new Map((tables.scoped_audio_write_claims??[]).map(row=>[row.hash,row]));
  const retired=new Map((tables.scoped_audio_retirements??[]).map(row=>[row.hash,row]));
  if(retired.size!==(tables.scoped_audio_retirements??[]).length||retired.size&&!trustedRetiredHistory)throw invalid();
  const blockedLessons=new Set([...(tables.goal_assignments??[]).map(row=>row.lesson_id),
    ...(tables.lesson_engine_seals??[]).map(row=>row.lesson_id)]);
  const freshGoals=new Set(lessons.filter(lesson=>{
    const job=jobs.get(lesson.origin_job_id),context=decoded(job?.context_snapshot);
    return job?.assignment_protocol===1&&job.status==='succeeded'&&context?.goalFreshAudio===1&&
      (tables.goal_assignments??[]).some(row=>row.lesson_id===lesson.id&&row.job_id===job.id&&row.learner_id===lesson.user_id&&row.subject_id===lesson.subject_id);
  }).map(lesson=>lesson.id));
  const scopedOrdinarySeals=new Set(lessons.filter(lesson=>{
    const job=jobs.get(lesson.origin_job_id),context=decoded(job?.context_snapshot);
    return job?.assignment_protocol!==1&&job?.status==='succeeded'&&context?.audioLessonKeys===1&&
      (tables.lesson_engine_seals??[]).some(row=>row.lesson_id===lesson.id&&row.goal_metadata_hash==='');
  }).map(lesson=>lesson.id));
  const longOriginals=new Set((tables.listening_original_voices??[]).map(row=>row.hash));
  const canonicalTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
  for(const [hash,row] of retired){
    const original=scopedVersions.get(hash), claim=claims.get(hash);
    if(!original||!claim||blockedLessons.has(row.lesson_id)&&!freshGoals.has(row.lesson_id)&&!scopedOrdinarySeals.has(row.lesson_id)||longOriginals.has(hash)&&!historyOnlyLongVoice({tables},hash)||
       original.lesson_id!==row.lesson_id||original.object_key!==row.object_key||original.object_version!==row.object_version||
       original.byte_sha256!==row.byte_sha256||original.bytes!==row.bytes||
       claim.lesson_id!==row.lesson_id||claim.object_key!==row.object_key||claim.origin_job_id!==original.origin_job_id||
       !AUDIO_HASH.test(row.evidence_hash)||row.policy!=='accepted-submission-168h'||!canonicalTime(row.prepared_at)||
       !canonicalTime(row.last_accepted_at)||Date.parse(row.prepared_at)-Date.parse(row.last_accepted_at)<168*60*60*1000||
       (row.dispatched_at!==null&&(!canonicalTime(row.dispatched_at)||row.dispatched_at<row.prepared_at))||
       (row.removed_at!==null&&(!canonicalTime(row.removed_at)||!row.dispatched_at||row.removed_at<row.dispatched_at)))throw invalid();
  }
  for (const lesson of lessons) {
    const payload = decoded(lesson.payload);
    const sealed = payload?.listeningRevision===1;
    const job = jobs.get(lesson.origin_job_id);
    // Transitional writers marked their attempts. Even a shortened marked
    // projection must keep the original synthesis recipe for its receipts.
    const marked = job && isMeasuredListeningLease(job);
    const context = decoded(job?.context_snapshot) ?? {};
    const freshGoal=job?.assignment_protocol===1&&context.goalFreshAudio===1;
    const scopedId=freshGoal||job?.assignment_protocol!==1&&context.audioLessonKeys===1?lesson.id:undefined;
    const projections = rows.get(lesson.id) ?? new Map();
    const inspected = new Set();
    for (const [id,row] of projections) {
      if (hasExtendedStoredAudio(decoded(row.payload)?.audio) ||
          (marked||scopedId) && (row.stimulus==='audio' || row.audio_hash_f || row.audio_hash_m)) inspected.add(id);
    }
    const items = Array.isArray(payload?.items) ? payload.items : [];
    for (const item of items) {
      if (item?.audio && (sealed || marked || scopedId || hasExtendedStoredAudio(item.audio))) inspected.add(item.id);
    }
    if (!sealed && !inspected.size) continue;
    if (lesson.package_version!=='3') throw Error('Export has invalid Listening lesson package version');

    const parsed = lessonPackageV3.safeParse(payload);
    const { contextHash, ...basis } = context;
    if (!parsed.success || job?.kind !== 'plan' || job.status !== 'succeeded' ||
        job.learner_id !== lesson.user_id ||
        (job.subject_id !== lesson.subject_id &&
          !(scopedId && !job.subject_id && context.subjects?.some(subject=>subject.subjectId===lesson.subject_id))) ||
        context.jobId !== job.id || contextHash !== job.context_hash ||
        contextHash !== 'sha256:' + digest(canonical(basis))) throw invalid();

    const goal = job.assignment_protocol === 1;
    if (goal && !manifests) {
      manifests = new Map();
      for (const raw of [].concat(goalAudioManifest ?? [])) {
        const manifest = parseGoalListenManifest(raw);
        if (!manifest) throw Error('Invalid trusted Goal listening manifest');
        manifests.set(digest(canonical({ version:manifest.version, entries:Object.fromEntries(manifest.entries) })),manifest);
      }
    }
    const approved = (sealed||freshGoal) && goal && approvedGoal(context, manifests);
    if (goal && !approved) throw Error('Sealed Goal listening restore requires the matching trusted audio manifest');

    for (const item of parsed.data.items) {
      const {id,audio} = item;
      if (!audio || !inspected.delete(id)) continue;
      const row = projections.get(id);
      const projected = decoded(row?.payload);
      const saved = audioParts(audio);
      const projection = audioParts(projected?.audio);
      const long = hasExtendedStoredAudio(audio) || hasExtendedStoredAudio(projected?.audio);
      if (long && (!marked || job.lease_client_id!==openAiLeaseClientId ||
          subjectOwners.get(lesson.subject_id)!==lesson.user_id || !deliveredBy(job,lesson))) throw invalid();
      const f = assets.get(row?.audio_hash_f), m = assets.get(row?.audio_hash_m);
      if (!row || row.stimulus !== 'audio' || !f || !m) throw invalid();
      const duration = Math.max(f.duration_ms,m.duration_ms);
      if (sealed) {
        if (row.audio_hash_f!==saved.hashF || row.audio_hash_m!==saved.hashM || duration!==saved.durationMs ||
            canonical(projected)!==canonical({...item,rubric:undefined})) throw invalid();
      } else {
        const legacyItem = payload.engineRevision===2 ? {...item,rubric:undefined} : item;
        if (!projected?.audio || canonical({...projected,audio:projection.spec})!==canonical(legacyItem) ||
            projection.hashF!==undefined && projection.hashF!==row.audio_hash_f ||
            projection.hashM!==undefined && projection.hashM!==row.audio_hash_m ||
            projection.durationMs!==undefined && projection.durationMs!==duration)
          throw invalid();
      }
      if ((!sealed || long) && (row.learner_id!==lesson.user_id || row.subject_id!==lesson.subject_id ||
          row.prompt_hash!==digest(item.prompt.normalize('NFC').toLowerCase().replace(/\s+/g,' ').trim()))) throw invalid();
      const spec = saved.spec;
      const admitted = approved ? goalListenAssetVoices : context.tts?.voices?.[spec.lang];
      if (!admitted?.f || !admitted.m ||
          (approved && canonical(spec)!==canonical(approved.entry.audio))) throw invalid();
      const realtime = !goal && job.lease_client_id===openAiLeaseClientId && realtimeSynthesisPair(admitted);
      for (const [variant,asset] of [['f',f],['m',m]]) {
        if (!(realtime && matchesVariant(asset,spec,realtime,variant,scopedId)) &&
            (long || !matchesVariant(asset,spec,admitted,variant,scopedId)))
          throw invalid();
        if(scopedId){
          const scoped=scopedVersions.get(asset.hash);
          if(scoped?.lesson_id!==scopedId||scoped.voice_role!==variant||scoped.origin_job_id!==job.id)throw invalid();
        }
        if(long&&historyOnlyLongVoice({tables},asset.hash))continue;
        if(!long&&scopedId&&retired.get(asset.hash)?.removed_at)continue;
        if (long && !trustedSnapshot) throw Error('Extended Listening restore requires a trusted snapshot digest');
        if (approved) {
          if (!checkObject(readListeningAudio ?? readGoalAudio,asset,freshGoal?scopedVersions.get(asset.hash).byte_sha256:approved.bytes[variant],true))
            throw Error('Sealed Goal listening restore requires matching verified audio objects');
        } else if (long || sealed || scopedId&&!retired.get(asset.hash)?.removed_at) {
          const receipt = receipts.get(asset.hash);
          const archived = trustedAudioDigests && Object.hasOwn(trustedAudioDigests,asset.hash) ? trustedAudioDigests[asset.hash] : undefined;
          const expected = long ? archived : archived ?? receipt;
          if (!AUDIO_HASH.test(expected) || (archived && receipt && archived!==receipt) ||
              !checkObject(readListeningAudio,asset,expected,(long || scopedId) && asset.r2_key.endsWith('.wav')))
            throw Error('Listening restore requires matching verified audio objects and trusted digests for extended items');
        }
      }
    }
    if (inspected.size) throw invalid();
  }
}
