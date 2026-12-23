import { createHash } from 'node:crypto';
import { canonical } from '../ai-jobs/context/common.ts';
import {
  extendedListeningPairs, listeningArchiveVoiceKey, listeningCustodyPaths,
  listeningExportIdentity, originalListeningVoices,
} from './listening-export-custody.ts';
import {historyOnlyLongVoice} from './scoped-long-custody.ts';
import { pcmWavDurationMs } from './wav.ts';

/**
 * The expected identity and receipt come from the protected backup readback. Check
 * the entire original snapshot before looking at lesson/delivery markers.
 */
export function verifyListeningExportCustody(snapshot, proof, historySnapshot=snapshot) {
  const {expected,receipt,readArchivedVoice,readDestinationVoice} = proof ?? {};
  if (!expected || !receipt || receipt.version !== 1 || receipt.canonicalVersion !== 'sorted-json-utf8-v1' ||
      typeof expected.environment !== 'string' || typeof expected.snapshotSha256 !== 'string' ||
      canonical(receipt.identity) !== canonical(expected) || !Array.isArray(receipt.voices) ||
      typeof readArchivedVoice !== 'function' || typeof readDestinationVoice !== 'function')
    throw Error('Missing or conflicting trusted Listening export custody');
  const sha256 = createHash('sha256').update(canonical(snapshot)).digest('hex');
  if (snapshot.format !== 4 || snapshot.downloadScope ||
      canonical(listeningExportIdentity(snapshot,expected.environment,sha256)) !== canonical(expected))
    throw Error('Export does not match the trusted Listening snapshot digest and identity');
  const {root} = listeningCustodyPaths(expected);
  const originals = originalListeningVoices(snapshot,extendedListeningPairs(snapshot)).filter(voice=>!historyOnlyLongVoice(snapshot,voice.hash));
  const durations = new Map(snapshot.tables.audio_assets.map(asset=>[asset.hash,asset.duration_ms]));
  if (!originals.length || originals.length !== receipt.voices.length)
    throw Error('Missing or conflicting original Listening voices');
  for (const [index, original] of originals.entries()) {
    const {archiveVersion,archiveKey,...source} = receipt.voices[index];
    if (canonical(source) !== canonical(original) || typeof archiveVersion !== 'string' || !archiveVersion ||
        archiveKey !== listeningArchiveVoiceKey(root,original))
      throw Error('Missing or conflicting original Listening voice generation');
    // New scoped copies also carry the durable one-use archive write witness.
    // Older backups may lack it; they remain recoverable with the original
    // byte/version checks, but cannot authorize any retirement from it.
    const managed=(snapshot.tables.scoped_long_audio_custody??[]).find(row=>row.hash===original.hash);
    if(managed&&(managed.lesson_id!==original.object_key.split('/')[1]||managed.original_key!==original.object_key||
      managed.original_version!==original.object_version||managed.archive_key!==archiveKey||managed.archive_version!==archiveVersion||!managed.confirmed_at))
      throw Error('Original Listening archive differs from managed custody');
    if(historyOnlyLongVoice(historySnapshot,original.hash))continue;
    const archived = readArchivedVoice(archiveKey, original.bytes);
    if (archived?.key !== archiveKey || archived.version !== archiveVersion ||
        !(archived.bytes instanceof Uint8Array) || archived.bytes.byteLength !== original.bytes ||
        createHash('sha256').update(archived.bytes).digest('hex') !== original.byte_sha256 ||
        pcmWavDurationMs(archived.bytes.buffer.slice(archived.bytes.byteOffset,
          archived.bytes.byteOffset + archived.bytes.byteLength)) !== durations.get(original.hash))
      throw Error('Original Listening archive voice differs from trusted custody');
    const destination = readDestinationVoice(original.object_key, original.bytes);
    if (destination?.key !== original.object_key || destination.version !== original.object_version ||
        !(destination.bytes instanceof Uint8Array) || destination.bytes.byteLength !== original.bytes ||
        createHash('sha256').update(destination.bytes).digest('hex') !== original.byte_sha256)
      throw Error('Standby Listening original generation or bytes differ from the protected backup');
  }
  return {
    trustedListeningSnapshotSha256:sha256,
    trustedAudioDigests:Object.fromEntries(originals.map(voice=>[voice.hash,voice.byte_sha256])),
  };
}
