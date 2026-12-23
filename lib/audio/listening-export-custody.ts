import {audioObjectKey,LESSON_AUDIO_ID} from './lesson-key.mjs';
import {ensureScopedLongArchive,historyOnlyLongVoice,matchesLongCustody,type LongCustodyDb,type LongCustodyRow} from './scoped-long-custody.ts';
import { createAudioObject } from './create.ts';
import { canonical } from '../ai-jobs/context/common.ts';
import type { LearningBackup } from '../backup-store.ts';
import { sha256Hex } from '../hash.ts';
import { exceedsLegacyListeningLimit } from '../contracts/lesson-package-v3.ts';
import { audioByteDigest, readVerifiedAudioBytes } from './content-receipt.ts';
import { AUDIO_HASH } from './hash.mjs';
import { extendedListeningScope, type OriginalListeningVoice } from './listening-original-voices.ts';
import { pcmWavDurationMs } from './wav.ts';

export type ListeningCustodyBucket = Pick<R2Bucket,'get' | 'put'>;
const unavailable = () => Error('Original extended Listening custody is incomplete.');
export const listeningCustodyScope = 'learning-hub-original-listening';

export type ListeningExportIdentity = {
  scope: typeof listeningCustodyScope;
  environment: string;
  deploymentId: string;
  backupId: string;
  exportedAt: string;
  format: 4;
  snapshotSha256: string;
};

export function listeningExportIdentity(snapshot: LearningBackup, environment: string, snapshotSha256: string): ListeningExportIdentity {
  return {scope:listeningCustodyScope,environment,deploymentId:snapshot.deploymentId,
    backupId:snapshot.backupId,exportedAt:snapshot.exportedAt,format:snapshot.format,snapshotSha256};
}

export function listeningCustodyPaths(identity: ListeningExportIdentity) {
  if (!identity.environment || !identity.deploymentId || !identity.backupId || !AUDIO_HASH.test(identity.snapshotSha256))
    throw unavailable();
  const root = ['listening-custody','v1',identity.environment,identity.deploymentId]
    .map(encodeURIComponent).join('/');
  return {root, receiptKey:`${root}/exports/${encodeURIComponent(identity.backupId)}/${identity.snapshotSha256}.json`};
}

function extended(audio: {lines?: {text:string}[]} | undefined) {
  return Array.isArray(audio?.lines) && exceedsLegacyListeningLimit({
    lines:audio.lines.filter(line=>typeof line?.text === 'string'),
  });
}

function decode(payload: unknown) {
  if (typeof payload !== 'string') return;
  try { return JSON.parse(payload); } catch { return; }
}

// Inspect both projections so removing a marker from one cannot hide a long item.
export function extendedListeningPairs(snapshot: LearningBackup) {
  const pairs = new Map<string,{f:string; m:string}>();
  const rows = new Map((snapshot.tables.lesson_items ?? []).map(row=>[JSON.stringify([row.lesson_id,row.item_id]),row]));
  const addPair = (row: Record<string,unknown> | undefined) => {
    if (!row || row.stimulus !== 'audio' || typeof row.audio_hash_f !== 'string' || typeof row.audio_hash_m !== 'string' ||
        !AUDIO_HASH.test(row.audio_hash_f) || !AUDIO_HASH.test(row.audio_hash_m) || row.audio_hash_f === row.audio_hash_m)
      throw unavailable();
    const pair = {f:row.audio_hash_f,m:row.audio_hash_m};
    pairs.set(JSON.stringify(pair),pair);
  };
  for (const row of rows.values())
    if (extended(decode(row.payload)?.audio)) addPair(row);
  for (const lesson of snapshot.tables.learning_lessons ?? []) {
    const items = decode(lesson.payload)?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items)
      if (extended(item?.audio)) addPair(rows.get(JSON.stringify([lesson.id,item.id])));
  }
  return [...pairs.values()];
}

export type ListeningCustodyVoice = OriginalListeningVoice & {archiveKey:string; archiveVersion:string};
export type ListeningCustodyReceipt = {
  version: 1;
  canonicalVersion: 'sorted-json-utf8-v1';
  identity: ListeningExportIdentity;
  voices: ListeningCustodyVoice[];
};

export function listeningArchiveVoiceKey(root:string, source:OriginalListeningVoice) {
  return `${root}/voices/${encodeURIComponent(source.object_version)}/${source.hash}.wav`;
}

export function originalListeningVoices(snapshot: LearningBackup, pairs: ReturnType<typeof extendedListeningPairs>) {
  const rows = snapshot.tables.listening_original_voices ?? [];
  const voices = new Map(rows.map(row=>[row.hash,row]));
  if (voices.size !== rows.length) throw unavailable();
  const assets = new Map((snapshot.tables.audio_assets ?? []).map(row=>[row.hash,row]));
  const digests = new Map((snapshot.tables.audio_asset_digests ?? []).map(row=>[row.hash,row.byte_sha256]));
  const required = new Map<string,OriginalListeningVoice>();
  for (const [hash,voice] of voices) {
    const asset = assets.get(hash);
    const scope = typeof voice.object_key==='string' && voice.object_key.startsWith('audio/les_') ? voice.object_key.split('/')[1] : undefined;
    if (scope!==undefined && (!LESSON_AUDIO_ID.test(scope) ||
        (snapshot.tables.lesson_items??[]).some(item=>
          (item.audio_hash_f===hash||item.audio_hash_m===hash)&&item.lesson_id!==scope))) throw unavailable();
    if (typeof hash !== 'string' || !AUDIO_HASH.test(hash) || !asset || voice.scope !== extendedListeningScope ||
        (voice.voice_role !== 'f' && voice.voice_role !== 'm') ||
        voice.object_key !== audioObjectKey(hash,'audio/wav',scope) || asset.r2_key !== voice.object_key || asset.bytes !== voice.bytes ||
        typeof voice.object_version !== 'string' || !voice.object_version ||
        typeof voice.byte_sha256 !== 'string' || !AUDIO_HASH.test(voice.byte_sha256) ||
        digests.get(hash) !== voice.byte_sha256) throw unavailable();
    required.set(hash,voice as OriginalListeningVoice);
  }
  for (const pair of pairs) {
    const f = required.get(pair.f), m = required.get(pair.m);
    if (f?.voice_role !== 'f' || m?.voice_role !== 'm' || f.byte_sha256 === m.byte_sha256) throw unavailable();
  }
  return [...required.values()].sort((a,b)=>a.hash.localeCompare(b.hash));
}

/** Archive claims settle before the final immutable backup snapshot is captured.
 * Existing historical unscoped voices retain their previous custody path. */
export async function prepareScopedLongArchives(snapshot:LearningBackup,environment:string,
  db:LongCustodyDb,uploads:ListeningCustodyBucket|undefined,at:Date){
  const originals=originalListeningVoices(snapshot,extendedListeningPairs(snapshot));
  const scoped=originals.filter(voice=>voice.object_key.startsWith('audio/les_')&&!historyOnlyLongVoice(snapshot,voice.hash));
  if(!scoped.length)return false;
  if(!uploads)throw unavailable();
  const identity=listeningExportIdentity(snapshot,environment,await sha256Hex(canonical(snapshot)));
  const {root}=listeningCustodyPaths(identity);
  let incomplete=false;
  for(const voice of scoped){
    const lessonId=voice.object_key.split('/')[1];
    try{
      if(!await ensureScopedLongArchive(db,uploads,voice,lessonId,listeningArchiveVoiceKey(root,voice),at))incomplete=true;
    }catch{incomplete=true;}
  }
  // An uncertain copy cannot approve a complete backup, but it does not
  // prevent the other exact open voices from acquiring their own copies.
  if(incomplete)throw unavailable();
  return true;
}

/** Called only on snapshots captured in the stored-backup transaction. */
export async function captureListeningExport(
  snapshot: LearningBackup, environment: string, uploads?: ListeningCustodyBucket,
) {
  const pairs = extendedListeningPairs(snapshot);
  const originals = originalListeningVoices(snapshot,pairs).filter(voice=>!historyOnlyLongVoice(snapshot,voice.hash));
  if (!originals.length) return null;
  if (!uploads || snapshot.downloadScope) throw unavailable();
  const identity = listeningExportIdentity(snapshot,environment,await sha256Hex(canonical(snapshot)));
  const {root,receiptKey} = listeningCustodyPaths(identity);
  const assets = new Map(snapshot.tables.audio_assets.map(row=>[row.hash,row]));
  const voices: ListeningCustodyVoice[] = [];
  for (const voice of originals) {
    const bytes = await readVerifiedAudioBytes(uploads,voice.object_key,voice.bytes,voice.byte_sha256,voice.object_version);
    if (!bytes || pcmWavDurationMs(bytes) !== assets.get(voice.hash)?.duration_ms) throw unavailable();
    const archiveKey = listeningArchiveVoiceKey(root,voice);
    const lessonId=voice.object_key.startsWith('audio/les_')?voice.object_key.split('/')[1]:undefined;
    const custody=lessonId?(snapshot.tables.scoped_long_audio_custody??[]).find(row=>row.hash===voice.hash) as LongCustodyRow|undefined:undefined;
    if(lessonId&&(!matchesLongCustody(custody??null,voice,lessonId,archiveKey)||!custody?.archive_version||
      custody.original_delete_dispatched_at||custody.archive_delete_dispatched_at))throw unavailable();
    const copy = lessonId?null:await createAudioObject(uploads, { kind: 'archiveVoice', key: archiveKey, bytes });
    const object = await uploads.get(archiveKey);
    if (!object || object.key !== archiveKey || !object.version || object.size !== voice.bytes ||
        (copy && object.version !== copy.version)||(custody&&object.version!==custody.archive_version)) throw unavailable();
    const stored = await object.arrayBuffer();
    if (stored.byteLength !== voice.bytes || await audioByteDigest(stored) !== voice.byte_sha256) throw unavailable();
    voices.push({...voice,archiveKey,archiveVersion:object.version});
  }
  const record: ListeningCustodyReceipt = {version:1,canonicalVersion:'sorted-json-utf8-v1',identity,voices};
  const body = canonical(record);
  const put = await createAudioObject(uploads, { kind: 'archiveReceipt', key: receiptKey, record });
  const readback = await uploads.get(receiptKey);
  if (!readback || readback.key !== receiptKey || !readback.version ||
      readback.size !== new TextEncoder().encode(body).length || (put && put.version !== readback.version) ||
      await readback.text() !== body) throw unavailable();
  return {receiptKey,receiptVersion:readback.version,snapshotSha256:identity.snapshotSha256};
}
