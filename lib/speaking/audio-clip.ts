import { audioPacket, CLIP_RATE, MAX_CLIP_SEGMENTS, MAX_WAV_BYTES, WAV_HEADER_BYTES, type ClipSegment } from './audio-packet.ts';
import { speakingDeadlineMs } from './control.ts';

export { CLIP_RATE };
export const MIN_CLIP_VOICED_MS = 2_000;
const voicedRms = 0.01;
const pauseKeepMs = 1000;
const toMs = (samples: number) => samples * 1000 / CLIP_RATE;

/** One in-memory buffer for the existing call mic. Original times identify gaps removed from the WAV. */
export class ClipRecorder {
  private bytes: Uint8Array<ArrayBuffer> | null = new Uint8Array(MAX_WAV_BYTES);
  private pcm: Int16Array | null = new Int16Array(this.bytes!.buffer, WAV_HEADER_BYTES);
  private length = 0;
  private voiced = 0;
  private pause = Infinity;
  private bridge = false;
  private starts: ClipSegment[] = [];
  private end = 0;
  /** A provisional newest block can contain the start of Bột's audio before the playback gate flips. */
  private mark: { length: number; voiced: number; segments: number; end: number } | null = null;

  /** callAtMs is the end of the mic block on the page's original call clock. */
  push(input: Float32Array, sampleRate: number, afterPartnerMs: number | null, callAtMs: number) {
    const pcm = this.pcm;
    if (!pcm || !Number.isFinite(callAtMs) || !(sampleRate >= CLIP_RATE && sampleRate <= 192_000)) return;
    this.mark = null;
    const ratio = sampleRate / CLIP_RATE;
    const blockSamples = Math.floor(input.length / ratio);
    const blockStart = Math.max(this.end, callAtMs - toMs(blockSamples), 0);
    const count = Math.min(blockSamples, pcm.length - this.length, Math.floor((speakingDeadlineMs - blockStart) * CLIP_RATE / 1000));
    if (count <= 0) return;

    let sum = 0;
    for (const value of input) sum += value * value;
    const speech = Math.sqrt(sum / input.length) > voicedRms;
    if (!speech) this.bridge = false;
    const ms = toMs(count);
    // Missing audio (e.g. suspended audio graph) is a gap and gets its own timeline boundary.
    if (blockStart - this.end > 50) this.pause = Infinity;
    if (!speech && this.pause + ms > pauseKeepMs) { this.pause = Infinity; return; }
    const starting = this.pause === Infinity;
    if (starting && this.bridge) return;
    if (starting && this.starts.length >= MAX_CLIP_SEGMENTS) { this.clear(); return; }
    this.pause = speech ? 0 : this.pause + ms;
    this.mark = { length: this.length, voiced: this.voiced, segments: this.starts.length, end: this.end };
    if (starting) {
      const begin = Math.round(blockStart);
      this.starts.push([Math.round(toMs(this.length)), begin, afterPartnerMs === null ? null
        : Math.min(begin, Math.max(0, Math.round(afterPartnerMs - (callAtMs - blockStart))))]);
    }
    this.end = blockStart + ms;
    if (speech) this.voiced += ms;
    // Decimation keeps pitch and timing. The input is the call mic with browser echo/noise processing.
    for (let index = 0; index < count; index++) {
      const from = Math.floor(index * ratio), to = Math.max(from + 1, Math.floor((index + 1) * ratio));
      let total = 0;
      for (let at = from; at < to; at++) total += input[at];
      const value = Math.max(-1, Math.min(1, total / (to - from)));
      pcm[this.length++] = Math.round(value < 0 ? value * 32768 : value * 32767);
    }
  }

  skipBlock(reason: 'local' | 'echo') {
    this.rollback();
    this.pause = Infinity;
    // A local gap starts a new span, but only possible echo requires a quiet block before speech.
    // Muting or reconnecting must not clear an echo boundary already established by playback.
    if (reason === 'echo') this.bridge = true;
  }

  private rollback() {
    if (!this.mark) return;
    this.pcm?.fill(0, this.mark.length, this.length);
    this.length = this.mark.length;
    this.voiced = this.mark.voiced;
    this.starts.length = this.mark.segments;
    this.end = this.mark.end;
    this.mark = null;
  }

  get voicedMs() { return Math.round(this.mark?.voiced ?? this.voiced); }
  get durationMs() { return Math.round(toMs(this.mark?.length ?? this.length)); }
  get usable() { return !!this.pcm && this.voicedMs >= MIN_CLIP_VOICED_MS; }

  /** Seal once on close; the Blob snapshots the bytes so the original buffer can be wiped immediately. */
  take(requestId: string, callMs: number): Blob | null {
    this.rollback();
    const bytes = this.bytes;
    try {
      if (!bytes || !this.usable) return null;
      const wav = bytes.subarray(0, WAV_HEADER_BYTES + this.length * 2);
      writeHeader(wav);
      const duration = Math.min(speakingDeadlineMs, Math.max(Math.round(this.end), Math.round(callMs)));
      return audioPacket(requestId, { callMs:duration, segments:this.starts }, wav);
    } finally { this.clear(); }
  }

  clear() {
    this.bytes?.fill(0);
    this.bytes = this.pcm = null;
    this.length = this.voiced = this.end = 0;
    this.starts = [];
    this.mark = null;
  }
}

function writeHeader(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at: number, value: string) => { for (let index = 0; index < 4; index++) bytes[at + index] = value.charCodeAt(index); };
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, CLIP_RATE, true); view.setUint32(28, CLIP_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, bytes.length - WAV_HEADER_BYTES, true);
}

export function wavBytes(samples: Int16Array) {
  const bytes = new Uint8Array(WAV_HEADER_BYTES + samples.length * 2);
  writeHeader(bytes);
  new Int16Array(bytes.buffer, WAV_HEADER_BYTES).set(samples);
  return bytes;
}
