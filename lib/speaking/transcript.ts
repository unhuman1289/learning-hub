/**
 * The post-call transcript of one Speaking call, assembled in the call room's memory only (never storage, D1 or
 * history) and dropped about two minutes after the close. It is separate from the live-caption and evidence buffers,
 * which keep only the latest 96 fragments: here the whole call is kept up to fixed bounds, so the opening sentence is
 * never pushed out by later ones. When a bound is reached the later fragments are dropped instead (the opening has
 * precedence) and the transcript says it is partial.
 *
 * Coverage is reported, never assumed: `truncated` (a bound was hit), `gaps` (a reconnect started a new provider
 * session, so words around the switch may be missing) and `settling` (asked for while late fragments of the last
 * words may still arrive after Hang Up).
 */
type Who = 'learner' | 'bot';
type Fragment = { id: string; who: Who; at: number; end: number; text: string };
export type TranscriptLine = { who: Who; text: string };
export type TranscriptCoverage = { truncated: boolean; gaps: number; settling: boolean };

/** A 5-minute call yields a few hundred deltas; these bounds leave ample room and keep memory small. */
export const maxTranscriptFragments = 2000;
export const maxTranscriptChars = 40_000;
/** Late deltas of the last words are still accepted this long after the call closes. */
export const transcriptTailMs = 3000;
const joinGapMs = 800;

export class TranscriptBuffer {
  private items: (Fragment & { generation: number })[] = [];
  private seen = new Set<string>();
  private chars = 0;
  private generation = -1;
  private sealAt = Infinity;
  private truncated = false;
  private gaps = 0;

  /** A provider session starts (first connect or a reconnect). A second one means words may be missing in between. */
  begin(generation: number) {
    // A room restarted mid-call holds none of the earlier sessions (the first provider session is generation 1).
    if (this.generation >= 0 ? generation !== this.generation : generation > 1) this.gaps++;
    this.generation = generation;
    this.sealAt = Infinity;
  }

  /** Adds one caption delta of the current session, once per event ID. Returns whether it was kept. */
  add(generation: number, fragment: Fragment, now: number) {
    if (generation !== this.generation || now >= this.sealAt) return false;
    const key = generation + ':' + fragment.id;
    if (this.seen.has(key)) return false;
    if (this.items.length >= maxTranscriptFragments || this.chars + fragment.text.length > maxTranscriptChars) {
      this.truncated = true;
      return false;
    }
    this.seen.add(key);
    this.chars += fragment.text.length;
    this.items.push({ ...fragment, generation });
    return true;
  }

  /** The call closed: accept the last words for a short tail, then nothing more. */
  seal(now: number) {
    this.sealAt = Math.min(this.sealAt, now + transcriptTailMs);
  }

  get empty() { return this.items.length === 0; }

  /** Lines in spoken order (session by session), consecutive deltas of one speaker joined without cutting text. */
  lines(): TranscriptLine[] {
    const sorted = [...this.items].sort((a, b) => a.generation - b.generation || a.at - b.at || a.end - b.end || a.id.localeCompare(b.id));
    const lines: (TranscriptLine & { generation: number; end: number })[] = [];
    for (const item of sorted) {
      const previous = lines.at(-1);
      if (previous && previous.who === item.who && previous.generation === item.generation && item.at - previous.end < joinGapMs) {
        previous.text += item.text;
        previous.end = Math.max(previous.end, item.end);
      } else lines.push({ who: item.who, text: item.text, generation: item.generation, end: item.end });
    }
    return lines.map(({ who, text }) => ({ who, text: text.trim() })).filter(line => line.text);
  }

  coverage(now: number): TranscriptCoverage {
    return { truncated: this.truncated, gaps: this.gaps, settling: now < this.sealAt };
  }

  clear() {
    this.items = [];
    this.seen.clear();
    this.chars = 0;
  }
}
