import { closeSync, fstatSync, openSync, readSync, readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { MAX_PCM_WAV_BYTES } from '../lib/audio/wav.ts';

function readBounded(directory,key,size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PCM_WAV_BYTES) return;
  const root = resolve(directory);
  const path = resolve(root,key);
  if (!path.startsWith(root+sep)) return;
  const fd = openSync(path,'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size) return;
    const bytes = Buffer.alloc(size);
    for (let offset=0;offset<size;) {
      const read = readSync(fd,bytes,offset,size-offset,offset);
      if (!read) return;
      offset += read;
    }
    if (fstatSync(fd).size === size) return bytes;
  } finally {
    closeSync(fd);
  }
}

export function restoreListeningInputs(args) {
  const manifests = process.argv.flatMap((arg,index) => arg === '--goal-listening-manifest' ? [process.argv[index+1]] : []);
  const directory = args['listening-audio-dir'];
  const digests = args['listening-audio-digests'];
  const history=args['trusted-audio-history-snapshot-sha256'];
  const historyAbsences=args['trusted-audio-history-absence-receipts'];
  if(historyAbsences&&!history)throw Error('A trusted snapshot digest is required with trusted audio absence receipts');
  const receipt = args['listening-custody'];
  const expected = args['expected-listening-export'];
  const archive = args['listening-custody-objects-dir'];
  const archiveIndex = args['listening-custody-object-versions'];
  const destinationIndex = args['listening-destination-object-versions'];
  const custodyInputs = [receipt,expected,archive,archiveIndex,destinationIndex];
  if (!manifests.length && !directory && !digests && !history && !custodyInputs.some(Boolean)) return {};
  const hasCustody = custodyInputs.every(Boolean);
  if (custodyInputs.some(Boolean) && !hasCustody)
    throw Error('Provide the trusted Listening receipt, expected export identity and archive and destination readback versions.');
  if (history&&!/^[a-f0-9]{64}$/.test(history))throw Error('Provide the digest from the protected audio history snapshot metadata');
  if (manifests.some(file=>!file || file.startsWith('--')) || !directory&&(manifests.length||digests||hasCustody))
    throw Error('Provide --listening-audio-dir and any required trusted manifests for sealed listening restore.');
  const readVersions = file=>new Map(JSON.parse(readFileSync(resolve(file),'utf8')).map(row=>[row.key,row.version]));
  const versions = hasCustody && readVersions(archiveIndex);
  const destinationVersions = hasCustody && readVersions(destinationIndex);
  return {
    goalAudioManifest:manifests.map(file=>readFileSync(resolve(file),'utf8')),
    ...(history&& {trustedHistorySnapshotSha256:history}),
    ...(historyAbsences&&{trustedHistoryAbsences:JSON.parse(readFileSync(resolve(historyAbsences),'utf8'))}),
    ...(digests && {trustedAudioDigests:JSON.parse(readFileSync(resolve(digests),'utf8'))}),
    ...(hasCustody && {listeningCustody:{
      receipt:JSON.parse(readFileSync(resolve(receipt),'utf8')),
      expected:JSON.parse(readFileSync(resolve(expected),'utf8')),
      readArchivedVoice(key,size) {
        const version = versions.get(key);
        if (typeof version === 'string') return {key,version,bytes:readBounded(archive,key,size)};
      },
      readDestinationVoice(key,size) {
        const version = destinationVersions.get(key);
        if (typeof version === 'string') return {key,version,bytes:readBounded(directory,key,size)};
      },
    }}),
    readListeningAudio(key,size) {
      if (directory&&/^audio\/(?:les_[a-f0-9]{20}\/)?[a-f0-9]{64}\.(?:wav|aac|m4a)$/.test(key)) return readBounded(directory,key,size);
    },
  };
}
