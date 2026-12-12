import { speakingDeadlineMs } from './control.ts';

export const FULL_AUDIO_GRANT = 2;
export const CLIP_RATE = 16_000;
export const WAV_HEADER_BYTES = 44;
export const MAX_WAV_BYTES = WAV_HEADER_BYTES + speakingDeadlineMs * CLIP_RATE * 2 / 1000;
// A new span needs a discarded interval and a new confirmed block. Even at 192 kHz,
// the 4096-frame tap consumes at least 40 ms of the call for two such blocks.
export const MAX_CLIP_SEGMENTS = Math.ceil(speakingDeadlineMs / 40) + 1;
export const MAX_TIMING_BYTES = MAX_CLIP_SEGMENTS * 32 + 256;
export const AUDIO_PACKET_TYPE = 'application/vnd.learning-hub.speaking-audio-v2';
const prefixBytes = 8;
export const MAX_FEEDBACK_BODY = prefixBytes + MAX_TIMING_BYTES + MAX_WAV_BYTES;
export const AUDIO_UPLOAD_TIMEOUT_MS = 180_000;
export const AUDIO_RESPONSE_TIMEOUT_MS = 60_000;

/** WAV start, original call start and last audible Bột gap, all in ms. */
export type ClipSegment = [atMs: number, callAtMs: number, afterPartnerMs: number | null];
export type ClipTiming = { callMs: number; segments: ClipSegment[] };
export type ClipCoverage = { callMs: number; retainedMs: number };

export function audioPacket(requestId: string, timing: ClipTiming, wav: Uint8Array<ArrayBuffer>) {
  const metadata = new TextEncoder().encode(JSON.stringify({ requestId, ...timing }));
  if (metadata.length > MAX_TIMING_BYTES || wav.length > MAX_WAV_BYTES) throw new RangeError('Speaking audio packet too large');
  const prefix = new DataView(new ArrayBuffer(prefixBytes));
  prefix.setUint32(0, metadata.length);
  prefix.setUint32(4, wav.length);
  return new Blob([prefix.buffer, metadata, wav], {type:AUDIO_PACKET_TYPE});
}

export class BadAudioPacket extends Error {
  readonly status: 400 | 413;
  constructor(status: 400 | 413) {
    super('Invalid speaking audio packet');
    this.status = status;
  }
}

/** Read the declared, bounded pieces directly into separate buffers. Never parse/upload a partial packet. */
export async function readAudioPacket(request: Request) {
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_FEEDBACK_BODY) throw new BadAudioPacket(413);
  if (request.headers.get('Content-Type') !== AUDIO_PACKET_TYPE || !request.body) throw new BadAudioPacket(400);
  const reader = request.body.getReader();
  const timeout = AbortSignal.any([request.signal, AbortSignal.timeout(AUDIO_UPLOAD_TIMEOUT_MS)]);
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  timeout.addEventListener('abort', cancel, {once:true});
  const prefix = new Uint8Array(prefixBytes);
  let prefixAt = 0, metadataAt = 0, wavAt = 0;
  let metadata: Uint8Array | undefined;
  let wav: Uint8Array<ArrayBuffer> | undefined;
  let complete = false;
  try {
    while (!timeout.aborted) {
      const {done, value} = await reader.read();
      if (done) break;
      let at = 0;
      if (!metadata) {
        const take = Math.min(value.length, prefixBytes - prefixAt);
        prefix.set(value.subarray(0, take), prefixAt);
        prefixAt += take;
        if (prefixAt < prefixBytes) continue;
        at = take;
        const header = new DataView(prefix.buffer);
        const metadataLength = header.getUint32(0), wavLength = header.getUint32(4);
        if (metadataLength > MAX_TIMING_BYTES || wavLength > MAX_WAV_BYTES) throw new BadAudioPacket(413);
        if (!metadataLength || wavLength <= WAV_HEADER_BYTES) throw new BadAudioPacket(400);
        metadata = new Uint8Array(metadataLength);
        wav = new Uint8Array(wavLength);
      }
      const metaTake = Math.min(value.length - at, metadata.length - metadataAt);
      metadata.set(value.subarray(at, at + metaTake), metadataAt);
      metadataAt += metaTake;
      at += metaTake;
      const audioTake = value.length - at;
      if (audioTake > wav!.length - wavAt) throw new BadAudioPacket(413);
      wav!.set(value.subarray(at), wavAt);
      wavAt += audioTake;
    }
    if (timeout.aborted || !metadata || !wav || wavAt !== wav.length) throw new BadAudioPacket(400);
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(metadata)); }
    catch { throw new BadAudioPacket(400); }
    complete = true;
    return {metadata:value, wav};
  } finally {
    timeout.removeEventListener('abort', cancel);
    if (!complete) { wav?.fill(0); cancel(); }
    reader.releaseLock();
  }
}

export function wavBase64(bytes: Uint8Array) {
  if ('toBase64' in bytes && typeof bytes.toBase64 === 'function') return bytes.toBase64() as string;
  // Encode independent chunks at whole base64 groups; no full-sized binary string.
  const chunks: string[] = [];
  for (let at = 0; at < bytes.length; at += 24_576) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(at, at + 24_576))));
  }
  return chunks.join('');
}
