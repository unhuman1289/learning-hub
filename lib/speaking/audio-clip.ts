import { AUDIO_CLIP_MAX_MS, MAX_CLIP_SEGMENTS, type ClipSegment } from './audio-feedback-notice.ts';

/**
 * The short learner-only excerpt for the trial pronunciation feedback (docs/ops/SPEAKING-AUDIO-FEEDBACK.md), held in
 * page memory only. The call hook feeds it microphone blocks and says when to skip one (Bột audible or just finished,
 * mic muted, page hidden): skipped blocks are never stored, so Bột's voice and talk-over never enter the clip. The
 * newest block stays provisional until the next one passes too, so the block just before Bột starts (when the gate
 * may not have flipped yet) is dropped as well. After Bột, nothing is kept until the microphone has gone quiet once:
 * a delayed echo runs on from Bột's own audio without a gap, so it is never the start of a kept phrase, while a learner
 * who answers after a pause (even with Bột's exact words) is kept. This is a timing rule, not proof of who spoke; the
 * start of each kept phrase and how long after Bột it began are recorded for the feedback request. Only blocks that
 * sound like speech are kept, plus up to 400 ms of pause after speech; it stops at 15 seconds.
 * `clear()` zeroes and drops the buffer; nothing is written anywhere else.
 */
export const CLIP_RATE = 16_000;
export const MIN_CLIP_VOICED_MS = 2_000;
const capacity = CLIP_RATE * AUDIO_CLIP_MAX_MS / 1000;
const voicedRms = 0.01;
const pauseKeepMs = 400;

export class ClipRecorder {
  private pcm: Int16Array | null = new Int16Array(capacity);
  private length = 0;
  private voiced = 0;
  private pause = Infinity;
  /** Set by every skipped block; cleared by the first quiet block after it. While set, no phrase may start. */
  private bridge = false;
  private starts: ClipSegment[] = [];
  /** State before the provisional newest block; null when every stored block is final. */
  private mark: { length: number; voiced: number; segments: number } | null = null;

  /**
   * One block from the microphone at the context's sample rate. `skip` drops it and ends the current phrase.
   * `afterPartnerMs`: how long ago Bột was last audible (null when not yet in this call).
   */
  push(input: Float32Array, sampleRate: number, skip: boolean, afterPartnerMs: number | null = null) {
    const pcm = this.pcm;
    if (!pcm || !(sampleRate >= CLIP_RATE)) return;
    if (skip) { this.rollback(); this.pause = Infinity; this.bridge = true; return; }
    this.mark = null;
    if (this.length >= capacity) return;
    let sum = 0;
    for (const value of input) sum += value * value;
    const speech = input.length > 0 && Math.sqrt(sum / input.length) > voicedRms;
    if (!speech) this.bridge = false;
    const ratio = sampleRate / CLIP_RATE;
    const count = Math.min(Math.floor(input.length / ratio), capacity - this.length);
    const ms = count / CLIP_RATE * 1000;
    if (!speech && this.pause + ms > pauseKeepMs) { this.pause = Infinity; return; }
    const starting = this.pause === Infinity;
    if (starting && (this.bridge || this.starts.length >= MAX_CLIP_SEGMENTS)) return;
    this.pause = speech ? 0 : this.pause + ms;
    this.mark = { length: this.length, voiced: this.voiced, segments: this.starts.length };
    if (starting) this.starts.push({ atMs: Math.round(this.length / CLIP_RATE * 1000),
      afterPartnerMs: afterPartnerMs === null || !Number.isFinite(afterPartnerMs) ? null : Math.min(3_600_000, Math.max(0, Math.round(afterPartnerMs))) });
    if (speech) this.voiced += ms;
    // Box-average decimation to 16 kHz: cheap, and enough low-pass for speech.
    for (let index = 0; index < count; index++) {
      const from = Math.floor(index * ratio), to = Math.max(from + 1, Math.floor((index + 1) * ratio));
      let total = 0;
      for (let at = from; at < to; at++) total += input[at];
      const value = Math.max(-1, Math.min(1, total / (to - from)));
      pcm[this.length++] = Math.round(value < 0 ? value * 32768 : value * 32767);
    }
  }

  private rollback() {
    if (!this.mark) return;
    this.pcm?.fill(0, this.mark.length, this.length);
    this.length = this.mark.length;
    this.voiced = this.mark.voiced;
    this.starts.length = this.mark.segments;
    this.mark = null;
  }

  /** Final (non-provisional) speech and length. */
  get voicedMs() { return Math.round(this.mark ? this.mark.voiced : this.voiced); }
  get durationMs() { return Math.round((this.mark ? this.mark.length : this.length) / CLIP_RATE * 1000); }
  /** Enough clear speech to be worth offering at all. */
  get usable() { return !!this.pcm && this.voicedMs >= MIN_CLIP_VOICED_MS; }

  /** The clip as a canonical mono PCM16 16 kHz WAV in base64 with its phrase timing, then clears itself. */
  take(): { audio: string; segments: ClipSegment[] } | null {
    this.rollback();
    const pcm = this.pcm;
    if (!pcm || !this.usable) { this.clear(); return null; }
    const bytes = wavBytes(pcm.subarray(0, this.length));
    const segments = this.starts.map(segment => ({ ...segment }));
    this.clear();
    const audio = toBase64(bytes);
    bytes.fill(0);
    return { audio, segments };
  }

  clear() {
    this.pcm?.fill(0);
    this.pcm = null;
    this.length = 0;
    this.voiced = 0;
    this.pause = Infinity;
    this.bridge = false;
    this.starts = [];
    this.mark = null;
  }
}

export function wavBytes(samples: Int16Array) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) => { for (let index = 0; index < 4; index++) bytes[at + index] = value.charCodeAt(index); };
  text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, CLIP_RATE, true); view.setUint32(28, CLIP_RATE * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index++) view.setInt16(44 + index * 2, samples[index], true);
  return bytes;
}

function toBase64(bytes: Uint8Array) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}
