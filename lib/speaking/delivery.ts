import { z } from 'zod/v4';

/**
 * Delivery measures for a Speaking call, taken from the learner's own microphone signal in the browser while the call
 * runs. The audio is analysed frame by frame in memory (loudness and pitch per ~40 ms frame) and only the summary
 * numbers below leave the page. Nothing is recorded, and the provider's transcript is not used here: these are
 * acoustic measurements, reported as descriptions, never as a score, and never compared with a "native" accent.
 *
 * What the numbers can and cannot say:
 * - speaking time, response latency and pauses come from when the signal is louder than the room noise while Bột is
 *   silent (echo-cancelled microphone);
 * - pitch range and phrase-final rise/fall come from the fundamental frequency of voiced frames;
 * - syllable rate is an estimate from loudness peaks;
 * - intelligibility is not measured: nothing on this path can substantiate it.
 */
export type DeliveryFrame = { t: number; db: number; f0: number; skip: boolean; unavailable?: boolean };
export type DeliverySummary = {
  version: 1;
  /** At least `minSpeechMs` of the learner speaking. Without it every measure below is null. */
  enough: boolean;
  speechMs: number;
  turns: number;
  /** Median time from the end of Bột's turn to the start of the learner's answer. */
  latencyMs: number | null;
  /** Silences of 1 s or more inside the learner's own turns. */
  pauses: number;
  longestPauseMs: number | null;
  /** Spread of the voice's pitch (10th to 90th percentile), in semitones. */
  pitchRangeSt: number | null;
  /** How phrases ended before a pause: falling, rising or level pitch. */
  ends: { fall: number; rise: number; level: number } | null;
  syllablesPerSecond: number | null;
};
export const minSpeechMs = 6000;

/** Interpret the existing numeric summary when displaying a result. Keep acoustic data out of text-only exports. */
export function deliveryRemark(summary:DeliverySummary|null) {
  if (!summary?.enough) return 'Chưa đủ tín hiệu từ mic để nhận xét.';
  const pauses=summary.pauses ? `Ghi nhận ${summary.pauses} khoảng nghỉ 1–8 giây.` : 'Chưa ghi nhận khoảng nghỉ 1–8 giây.';
  const ends=summary.ends;
  if (!ends || !ends.fall && !ends.rise && !ends.level) return pauses+' Chưa đo được hướng giọng cuối cụm.';
  if (ends.fall && ends.rise) return pauses+' Có cụm kết bằng giọng lên, có cụm kết bằng giọng hạ.';
  if (ends.fall) return pauses+' Có cụm kết bằng giọng hạ.';
  if (ends.rise) return pauses+' Có cụm kết bằng giọng lên.';
  return pauses+' Giọng giữ ngang ở cuối những cụm đo được.';
}

const frameGapMs = 40;
const maxFrames = 8000;

/** Loudness (dBFS) and fundamental frequency (Hz, 0 when unvoiced) of one frame of microphone samples. */
export function frameFeatures(samples: ArrayLike<number>, sampleRate: number) {
  const n = samples.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += samples[i];
  mean /= n || 1;
  let power = 0;
  for (let i = 0; i < n; i++) power += (samples[i] - mean) ** 2;
  const db = 20 * Math.log10(Math.sqrt(power / (n || 1)) + 1e-9);
  if (db < -60 || n < 256 || !(sampleRate > 8000)) return { db, f0: 0 };
  // Halve the rate when it is high enough: pitch up to 400 Hz needs far less than 24 kHz.
  const step = sampleRate >= 32000 ? 2 : 1;
  const rate = sampleRate / step;
  const m = Math.floor(n / step);
  const y = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    let sum = 0;
    for (let k = 0; k < step; k++) sum += samples[i * step + k] - mean;
    y[i] = sum / step;
  }
  const squares = new Float64Array(m + 1);
  for (let i = 0; i < m; i++) squares[i + 1] = squares[i] + y[i] * y[i];
  const minLag = Math.max(2, Math.floor(rate / 400));
  const maxLag = Math.min(Math.ceil(rate / 70), Math.floor(m / 2));
  if (maxLag <= minLag + 2) return { db, f0: 0 };
  const scores = new Float64Array(maxLag + 2);
  let best = 0;
  for (let lag = minLag; lag <= maxLag + 1 && lag < m; lag++) {
    let r = 0;
    for (let i = 0; i + lag < m; i++) r += y[i] * y[i + lag];
    const a = squares[m - lag], b = squares[m] - squares[lag];
    const score = a > 0 && b > 0 ? r / Math.sqrt(a * b) : 0;
    scores[lag] = score;
    if (lag <= maxLag && score > best) best = score;
  }
  if (best < 0.6) return { db, f0: 0 };
  // The first strong peak, not a multiple of the period (octave error).
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    const s = scores[lag];
    if (s >= best * 0.85 && s >= scores[lag - 1] && s >= scores[lag + 1]) {
      const left = scores[lag - 1], right = scores[lag + 1];
      const curve = left - 2 * s + right;
      const offset = curve < 0 ? 0.5 * (left - right) / curve : 0;
      const f0 = rate / (lag + Math.max(-0.5, Math.min(0.5, offset)));
      return { db, f0: f0 >= 70 && f0 <= 400 ? f0 : 0 };
    }
  }
  return { db, f0: 0 };
}

const median = (values: number[]) => {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
};
const round = (value: number, places = 0) => Math.round(value * 10 ** places) / 10 ** places;

type Segment = { from: number; to: number; first: number; last: number; turn: number };

/** Summarises the frames of one call. Pure: the same frames always give the same numbers. */
export function summarizeDelivery(input: readonly DeliveryFrame[]): DeliverySummary {
  const empty: DeliverySummary = { version: 1, enough: false, speechMs: 0, turns: 0, latencyMs: null, pauses: 0, longestPauseMs: null,
    pitchRangeSt: null, ends: null, syllablesPerSecond: null };
  const frames = input.filter(frame => Number.isFinite(frame.t) && Number.isFinite(frame.db)).slice(0, maxFrames);
  const own = frames.filter(frame => !frame.skip);
  if (own.length < 10) return empty;
  const span = (i: number) => Math.min(100, Math.max(0, (frames[i + 1]?.t ?? frames[i].t + frameGapMs) - frames[i].t));
  const threshold = Math.max(percentile(own.map(frame => frame.db), 0.1) + 10, -50);
  const speech = frames.map(frame => !frame.skip && frame.db > threshold);
  // Loudness alone also picks up machinery and bursts of noise. Abstain if pitch tracking
  // cannot corroborate most candidate frames; do not turn those gaps into learner pauses.
  const loud = own.filter(frame => frame.db > threshold);
  if (!loud.length || loud.filter(frame => frame.f0 >= 70 && frame.f0 <= 400).length < loud.length / 2) return empty;
  // Bridge very short dips inside a word, then drop blips too short to be speech.
  for (let i = 0; i < frames.length;) {
    if (speech[i]) { i++; continue; }
    let j = i;
    while (j < frames.length && !speech[j] && !frames[j].skip) j++;
    if (i > 0 && j < frames.length && speech[i - 1] && speech[j] && frames[j].t - frames[i].t < 150) for (let k = i; k < j; k++) speech[k] = true;
    i = Math.max(j, i + 1);
  }
  const segments: Segment[] = [];
  const turnStarts: (number | null)[] = [null];
  let turn = 0, botFrom: number | null = null, interrupted = false;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].skip) {
      botFrom ??= frames[i].t;
      if (frames[i].unavailable) interrupted = true;
      continue;
    }
    if (botFrom !== null) {
      // A skipped stretch of 300 ms or more (Bột speaking, or the mic muted) separates two learner turns.
      if (interrupted || frames[i].t - botFrom >= 300) { turn++; turnStarts[turn] = interrupted ? null : frames[i].t; }
      interrupted = false;
      botFrom = null;
    } else if (i > 0 && frames[i].t - frames[i - 1].t > 200) {
      // The sampling loop stalled. Neither speech duration nor a pause spans missing frames.
      turn++;
      turnStarts[turn] = null;
    }
    if (!speech[i]) continue;
    const previous = segments.at(-1);
    if (previous && previous.turn === turn && previous.last === i - 1) { previous.last = i; previous.to = frames[i].t + span(i); }
    else segments.push({ from: frames[i].t, to: frames[i].t + span(i), first: i, last: i, turn });
  }
  // Speech is voiced: a loud stretch with almost no pitch (a click, a door, steady noise) is not the learner talking.
  const spoken = segments.filter(segment => segment.to - segment.from >= 100 &&
    frames.slice(segment.first, segment.last + 1).filter(frame => frame.f0 > 0).length >= 0.3 * (segment.last - segment.first + 1));
  const speechMs = round(spoken.reduce((sum, segment) => sum + segment.to - segment.from, 0));
  const turns = new Set(spoken.map(segment => segment.turn)).size;
  if (speechMs < minSpeechMs) return { ...empty, speechMs, turns };

  const latencies: number[] = [];
  const pauseLengths: number[] = [];
  for (let i = 0; i < spoken.length; i++) {
    const segment = spoken[i], previous = spoken[i - 1];
    if (previous?.turn !== segment.turn) {
      const opened = turnStarts[segment.turn];
      const latency = opened === null || opened === undefined ? NaN : segment.from - opened;
      if (latency >= 0 && latency <= 10_000) latencies.push(latency);
    } else {
      const gap = segment.from - previous.to;
      if (gap >= 1000 && gap <= 8000) pauseLengths.push(gap);
    }
  }

  const voiced = spoken.flatMap(segment => frames.slice(segment.first, segment.last + 1)).filter(frame => frame.f0 >= 70 && frame.f0 <= 400);
  let pitchRangeSt: number | null = null;
  let ends: DeliverySummary['ends'] = null;
  if (voiced.length >= 40) {
    const reference = median(voiced.map(frame => frame.f0));
    const semitone = (f0: number) => 12 * Math.log2(f0 / reference);
    const tones = voiced.map(frame => semitone(frame.f0));
    pitchRangeSt = round(Math.min(36, percentile(tones, 0.9) - percentile(tones, 0.1)), 1);
    const counted = { fall: 0, rise: 0, level: 0 };
    for (let i = 0; i < spoken.length; i++) {
      const segment = spoken[i], next = spoken[i + 1];
      if (segment.to - segment.from < 600 || (next && next.turn === segment.turn && next.from - segment.to < 400)) continue;
      const part = frames.slice(segment.first, segment.last + 1).filter(frame => frame.f0 >= 70 && frame.f0 <= 400);
      const end = segment.to;
      const last = part.filter(frame => frame.t >= end - 250).map(frame => semitone(frame.f0));
      const before = part.filter(frame => frame.t < end - 250 && frame.t >= end - 750).map(frame => semitone(frame.f0));
      if (last.length < 3 || before.length < 3) continue;
      const change = median(last) - median(before);
      counted[change <= -1 ? 'fall' : change >= 1 ? 'rise' : 'level']++;
    }
    if (counted.fall + counted.rise + counted.level) ends = counted;
  }

  let peaks = 0;
  for (const segment of spoken) {
    const part = frames.slice(segment.first, segment.last + 1);
    if (part.length < 3) continue;
    const smooth = part.map((_, i) => (part[Math.max(0, i - 1)].db + part[i].db + part[Math.min(part.length - 1, i + 1)].db) / 3);
    let lastPeak = -1;
    for (let i = 1; i < smooth.length - 1; i++) {
      if (!(smooth[i] > smooth[i - 1] && smooth[i] >= smooth[i + 1] && smooth[i] > threshold + 3)) continue;
      if (lastPeak >= 0) {
        let dip = Infinity;
        for (let k = lastPeak + 1; k < i; k++) dip = Math.min(dip, smooth[k]);
        if (Math.min(smooth[lastPeak], smooth[i]) - dip < 2) {
          if (smooth[i] > smooth[lastPeak]) lastPeak = i;
          continue;
        }
      }
      peaks++;
      lastPeak = i;
    }
  }
  // A stationary tone without syllabic modulation is also produced by tonal background noise.
  if (peaks < 3 && (pitchRangeSt === null || pitchRangeSt < 0.5)) return empty;
  return {
    version: 1, enough: true, speechMs, turns,
    latencyMs: latencies.length ? round(median(latencies)) : null,
    pauses: pauseLengths.length, longestPauseMs: pauseLengths.length ? round(Math.max(...pauseLengths)) : null,
    pitchRangeSt, ends,
    syllablesPerSecond: peaks >= 3 ? round(Math.min(15, peaks / (speechMs / 1000)), 1) : null,
  };
}

const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
/** What the server accepts from the page: bounded numbers only, consistent with "enough". */
export const deliverySummary = z.strictObject({
  version: z.literal(1),
  enough: z.boolean(),
  speechMs: z.number().int().min(0).max(300_000),
  turns: z.number().int().min(0).max(300),
  latencyMs: nullable(z.number().int().min(0).max(10_000)),
  pauses: z.number().int().min(0).max(300),
  longestPauseMs: nullable(z.number().int().min(1000).max(8000)),
  pitchRangeSt: nullable(z.number().min(0).max(36)),
  ends: nullable(z.strictObject({ fall: z.number().int().min(0).max(300), rise: z.number().int().min(0).max(300), level: z.number().int().min(0).max(300) })),
  syllablesPerSecond: nullable(z.number().min(0).max(15)),
}).refine(value => value.enough === value.speechMs >= minSpeechMs && (value.enough || (value.latencyMs === null &&
  value.pauses === 0 && value.longestPauseMs === null && value.pitchRangeSt === null && value.ends === null && value.syllablesPerSecond === null))
  && (value.pauses === 0) === (value.longestPauseMs === null));

/**
 * Collects frames from an analyser on the microphone, at most every 40 ms, only in memory. `skip` marks frames to
 * leave out (Bột speaking or the mic muted). `summary()` returns the numbers and forgets every frame.
 */
type MeterAnalyser = { fftSize: number; getFloatTimeDomainData(target: Float32Array<ArrayBuffer>): void };
/** Only a real Web Audio analyser with float samples and a real sample rate can be measured. */
export const canMeasure = (analyser: unknown, sampleRate: unknown): analyser is MeterAnalyser =>
  typeof (analyser as { getFloatTimeDomainData?: unknown })?.getFloatTimeDomainData === 'function' && typeof sampleRate === 'number' && sampleRate > 8000;

export class DeliveryMeter {
  private frames: DeliveryFrame[] = [];
  private last = -Infinity;
  private buffer: Float32Array<ArrayBuffer> | null = null;
  private analyser: MeterAnalyser | null = null;
  private sampleRate = 0;
  /** Points the meter at the analyser of the current microphone (a reconnect brings a new one). */
  attach(analyser: MeterAnalyser, sampleRate: number) {
    this.analyser = analyser;
    this.sampleRate = sampleRate;
    if (this.buffer?.length !== analyser.fftSize) this.buffer = null;
  }
  /** A stretch without measurement (reconnecting) separates turns instead of reading as a pause. */
  gap(now: number) {
    if (this.frames.length < maxFrames) this.frames.push({ t: now, db: -120, f0: 0, skip: true, unavailable:true });
  }
  sample(now: number, skip: boolean, unavailable = false) {
    if (!this.analyser || now - this.last < frameGapMs || this.frames.length >= maxFrames) return;
    this.last = now;
    if (skip || unavailable) { this.frames.push({ t: now, db: -120, f0: 0, skip: true, unavailable }); return; }
    const buffer = this.buffer ??= new Float32Array(this.analyser.fftSize);
    this.analyser.getFloatTimeDomainData(buffer);
    const { db, f0 } = frameFeatures(buffer, this.sampleRate);
    this.frames.push({ t: now, db, f0, skip: false });
  }
  /** Null when nothing was ever measured (no analyser in this browser). Forgets every frame either way. */
  summary() {
    const result = this.analyser ? summarizeDelivery(this.frames) : null;
    this.frames = [];
    this.buffer?.fill(0);
    this.analyser = null;
    return result;
  }
}
