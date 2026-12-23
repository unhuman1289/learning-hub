import {lessonAudioVariant,matchesScopedAudioObject} from './lesson-key.mjs';
import type { PlanContext } from '../contracts/ai-common.ts';
import { exceedsLegacyListeningLimit, type LessonPackage } from '../contracts/lesson-package-v3.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { verifyAudioBytes, type AudioReadBucket } from './content-receipt.ts';
import { audioVariant } from './hash.mjs';
import { realtimeSynthesisPair } from './openai-voices.ts';
import { confirmedOriginalListeningVoice, type OriginalSet } from './listening-original-voices.ts';
import { ApiError } from '../api-error.ts';

export class OriginalAudioMissing extends ApiError {
  constructor() { super(409,'Bài nghe dài cần hai bản thu gốc đã xác nhận.'); }
}

export type LessonAudio = { hashF: string; hashM: string; durationMs: number };

export async function confirmedAudioAsset(db: EvidenceDb, bucket: AudioReadBucket, hash: string, lessonId?:string) {
  type Row={duration_ms:number;bytes:number;r2_key:string;byte_sha256?:string};
  const row=await db.prepare(lessonId?
    `SELECT a.duration_ms,a.bytes,a.r2_key,d.byte_sha256 FROM audio_assets a
     JOIN audio_asset_digests d ON d.hash=a.hash WHERE a.hash=?`:
    'SELECT duration_ms,bytes,r2_key FROM audio_assets WHERE hash=?').bind(hash).first<Row>();
  if(!row)return null;
  if(lessonId){
    if(!row.byte_sha256||!row.r2_key.startsWith('audio/'+lessonId+'/')||
      !matchesScopedAudioObject(hash,row.r2_key,lessonId)||
      !await verifyAudioBytes(bucket,row.r2_key,row.bytes,row.byte_sha256))return null;
  }else if((await bucket.head(row.r2_key))?.size!==row.bytes)return null;
  return {hash,durationMs:row.duration_ms};
}

/** A new managed seal may only bind the exact variants whose bytes were read back. */
export async function verifyVersionedLessonAudio(db: EvidenceDb, bucket: AudioReadBucket | undefined, audio: ReadonlyMap<string, LessonAudio>) {
  if (!bucket?.get) return false;
  const hashes = [...new Set([...audio.values()].flatMap(asset=>[asset.hashF,asset.hashM]))];
  const {results:rows=[]} = await db.prepare(`SELECT a.hash,a.bytes,a.r2_key,d.byte_sha256 FROM json_each(?) h
    JOIN audio_assets a ON a.hash=h.value JOIN audio_asset_digests d ON d.hash=a.hash`)
    .bind(JSON.stringify(hashes)).all<{hash:string;bytes:number;r2_key:string;byte_sha256:string}>();
  if (rows.length !== hashes.length) return false;
  for (const row of rows)
    if (!await verifyAudioBytes(bucket,row.r2_key,row.bytes,row.byte_sha256)) return false;
  return true;
}

export async function resolveLessonAudio(
  db: EvidenceDb, lesson: LessonPackage, tts: PlanContext['tts'], bucket?: AudioReadBucket,
  internalRealtime = false, originals?: OriginalSet, lessonId?:string,
) {
  const assets = new Map<string, LessonAudio>();
  const variantFor=(audio:Parameters<typeof audioVariant>[0],pair:Parameters<typeof audioVariant>[1],role:'f'|'m')=>
    lessonId?lessonAudioVariant(lessonId,audio,pair,role):audioVariant(audio,pair,role);
  if (lesson.contract !== 'lesson-package/3') return { lesson, assets };
  const dropped = new Set<string>();
  for (const item of lesson.items) {
    if (!item.audio) continue;
    const pair = tts?.voices[item.audio.lang];
    if (pair && bucket) {
      const audio = item.audio;
      const extended = exceedsLegacyListeningLimit(audio);
      if (extended) {
        const synthesis = internalRealtime && realtimeSynthesisPair(pair);
        if (!synthesis) throw new OriginalAudioMissing();
        const [f,m] = await Promise.all((['f','m'] as const).map(async role => {
          const {hash,voices} = await variantFor(audio,synthesis,role);
          const saved = await confirmedOriginalListeningVoice(db,bucket,hash,role,lessonId);
          if (!saved || saved.row.lang !== audio.lang || saved.row.rate !== audio.rate ||
              saved.row.voices !== JSON.stringify(voices)) return null;
          return saved;
        }));
        if (!f || !m || f.byteDigest === m.byteDigest)
          throw new OriginalAudioMissing();
        originals?.set(f.hash,f.row);
        originals?.set(m.hash,m.row);
        assets.set(item.id,{hashF:f.hash,hashM:m.hash,durationMs:Math.max(f.durationMs,m.durationMs)});
        continue;
      }
      const [f, m] = await Promise.all((['f', 'm'] as const).map(async variant => {
        const { hash } = await variantFor(audio,pair,variant);
        const saved = await confirmedAudioAsset(db,bucket,hash,lessonId);
        if (saved || !internalRealtime) return saved;
        const synthesisPair = realtimeSynthesisPair(pair);
        if (!synthesisPair || (synthesisPair.f === pair.f && synthesisPair.m === pair.m)) return null;
        const synthesis = await variantFor(audio,synthesisPair,variant);
        return confirmedAudioAsset(db,bucket,synthesis.hash,lessonId);
      }));
      if (f && m) {
        assets.set(item.id, { hashF: f.hash, hashM: m.hash, durationMs: Math.max(f.durationMs, m.durationMs) });
        continue;
      }
    }
    dropped.add(item.id);
  }
  if (!dropped.size) return { lesson, assets };
  return {
    lesson: {
      ...lesson,
      items: lesson.items.filter(item => !dropped.has(item.id)),
      stages: lesson.stages.map(stage => ({ ...stage, itemIds: stage.itemIds.filter(id => !dropped.has(id)) })),
    },
    assets,
  };
}

export function audioColumns(audio?: LessonAudio) {
  return [audio ? 'audio' : 'text', audio?.hashF ?? null, audio?.hashM ?? null] as const;
}
