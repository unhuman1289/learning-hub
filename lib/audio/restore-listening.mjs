import { createHash } from 'node:crypto';
import { openAiLeaseClientId } from '../ai-jobs/assessment-recovery.ts';
import { canonical } from '../ai-jobs/context/common.ts';
import { goalListenEntry, goalListenSnapshot } from '../contracts/goal-assignment.ts';
import { lessonPackageV3 } from '../contracts/lesson-package-v3.ts';
import { goalListenAssetVoices, parseGoalListenManifest } from './goal-listen-assets.ts';
import { AUDIO_HASH, audioVariantInput } from './hash.mjs';
import { realtimeSynthesisPair } from './openai-voices.ts';
import { pcmWavDurationMs, MAX_PCM_WAV_BYTES } from './wav.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = () => Error('Export has invalid sealed listening audio');

function matchesVariant(asset, spec, pair, variant) {
  const { voices, input } = audioVariantInput(spec, pair, variant);
  const extension = input.endsWith('|pcm-wav-24000-v1') ? '.wav' : input.endsWith('|aac-adts-v1') ? '.aac' : '.m4a';
  return asset.hash === digest(input) && asset.r2_key === 'audio/' + asset.hash + extension &&
    asset.lang === spec.lang && asset.rate === spec.rate &&
    Number.isSafeInteger(asset.bytes) && asset.bytes > 0 &&
    Number.isSafeInteger(asset.duration_ms) && asset.duration_ms > 0 &&
    canonical(JSON.parse(asset.voices)) === canonical(voices);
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

/** Verify restored audio against the issued lease, never against voices supplied by the asset rows. */
export function verifySealedListeningAudio(tables, lessons, { goalAudioManifest, readGoalAudio, readListeningAudio, trustedAudioDigests } = {}) {
  const manifests = new Map();
  for (const raw of [].concat(goalAudioManifest ?? [])) {
    const manifest = parseGoalListenManifest(raw);
    if (!manifest) throw Error('Invalid trusted Goal listening manifest');
    manifests.set(digest(canonical({ version:manifest.version, entries:Object.fromEntries(manifest.entries) })),manifest);
  }
  const assets = new Map((tables.audio_assets ?? []).map(asset => [asset.hash, asset]));
  const receipts = new Map((tables.audio_asset_digests ?? []).map(row=>[row.hash,row.byte_sha256]));
  const jobs = new Map((tables.ai_jobs ?? []).map(job => [job.id, job]));
  const rows = new Map((tables.lesson_items ?? []).map(item => [JSON.stringify([item.lesson_id,item.item_id]), item]));

  for (const lesson of lessons) {
    const job = jobs.get(lesson.origin_job_id);
    const parsed = lessonPackageV3.safeParse(JSON.parse(lesson.payload));
    const context = JSON.parse(job?.context_snapshot ?? '{}');
    const { contextHash, ...basis } = context;
    if (!parsed.success || job?.kind !== 'plan' || job.status !== 'succeeded' ||
        job.learner_id !== lesson.user_id || job.subject_id !== lesson.subject_id ||
        context.jobId !== job.id || contextHash !== job.context_hash ||
        contextHash !== 'sha256:' + digest(canonical(basis))) throw invalid();

    const goal = job.assignment_protocol === 1;
    const approved = goal && approvedGoal(context, manifests);
    if (goal && !approved) throw Error('Sealed Goal listening restore requires the matching trusted audio manifest');

    for (const item of parsed.data.items) {
      const {id,audio} = item;
      if (!audio) continue;
      const row = rows.get(JSON.stringify([lesson.id,id]));
      const { hashF, hashM, durationMs, ...spec } = audio;
      if (!row || row.stimulus !== 'audio' || row.audio_hash_f !== hashF || row.audio_hash_m !== hashM ||
          canonical(JSON.parse(row.payload)) !== canonical({ ...item, rubric:undefined })) throw invalid();

      const admitted = approved ? goalListenAssetVoices : context.tts?.voices?.[spec.lang];
      if (!admitted?.f || !admitted.m ||
          (approved && canonical(spec) !== canonical(approved.entry.audio))) throw invalid();
      const realtime = !goal && job.lease_client_id === openAiLeaseClientId && realtimeSynthesisPair(admitted);
      const f = assets.get(hashF), m = assets.get(hashM);
      if (!f || !m || Math.max(f.duration_ms,m.duration_ms) !== durationMs) throw invalid();
      for (const [variant, asset] of [['f',f],['m',m]]) {
        if (!matchesVariant(asset,spec,admitted,variant) && !(realtime && matchesVariant(asset,spec,realtime,variant)))
          throw invalid();
        if (approved) {
          if (!checkObject(readListeningAudio ?? readGoalAudio,asset,approved.bytes[variant],true))
            throw Error('Sealed Goal listening restore requires matching verified audio objects');
        } else {
          const receipt = receipts.get(asset.hash);
          const archived = trustedAudioDigests && Object.hasOwn(trustedAudioDigests,asset.hash) ? trustedAudioDigests[asset.hash] : undefined;
          const expected = archived ?? receipt;
          if (!AUDIO_HASH.test(expected) || (archived && receipt && archived!==receipt) ||
              !checkObject(readListeningAudio,asset,expected,false))
            throw Error('Sealed listening restore requires matching verified audio objects');
        }
      }
    }
  }
}
