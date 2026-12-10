import { createHash } from 'node:crypto';
import { goalListenBank } from '../../lib/audio/goal-listen-bank.ts';
import { OPENAI_REALTIME_SPEECH_MODEL } from '../../lib/audio/openai-voices.ts';
import { pcmWav } from '../../lib/audio/wav.ts';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const bundleFixture = async (change=null) => {
  const variants = [];
  for (const id of ['de-bakery-v1','zh-cafe-v1']) {
    const entry = goalListenBank.find(e=>e.id===id);
    for (const variant of ['f','m']) {
      const wav = Buffer.from(pcmWav([new Uint8Array(48_000).fill(variants.length+1)]));
      variants.push({entry:id,entrySha256:entry.sha256,variant,locale:entry.audio.lang,rate:entry.audio.rate,
        voices:variant==='f'?{a:'marin',b:'cedar'}:{a:'cedar',b:'marin'},durationMs:1000,bytes:wav.length,
        sha256:sha(wav),wavBase64:wav.toString('base64')});
    }
  }
  const fixture = {version:'goal-listen-render-v1',model:OPENAI_REALTIME_SPEECH_MODEL,sampleRateHz:24_000,
    channels:1,bitDepth:16,responses:16,variants};
  change?.(fixture);
  return Buffer.from(JSON.stringify(fixture));
};
