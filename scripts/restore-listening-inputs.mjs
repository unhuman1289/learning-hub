import { closeSync, fstatSync, openSync, readSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function restoreListeningInputs(args) {
  const manifests = process.argv.flatMap((arg,index) => arg === '--goal-listening-manifest' ? [process.argv[index+1]] : []);
  const directory = args['listening-audio-dir'];
  if (!manifests.length && !directory) return {};
  if (!manifests.length || manifests.some(file=>!file || file.startsWith('--')) || !directory)
    throw Error('Provide both --goal-listening-manifest and --listening-audio-dir for sealed Goal listening restore.');
  return {
    goalAudioManifest:manifests.map(file=>readFileSync(resolve(file),'utf8')),
    readGoalAudio(key,size) {
      if (!/^audio\/[a-f0-9]{64}\.wav$/.test(key)) return;
      const fd = openSync(resolve(directory,key),'r');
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
    },
  };
}
