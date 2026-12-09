import { MAX_PCM_WAV_BYTES, PCM_WAV_HEADER_BYTES, pcmWav } from './wav.ts';

type Failure = 'invalid_event' | 'invalid_audio' | 'size_limit' | 'response_failed' | 'incomplete' | 'timeout' | 'transport_error';

/** Offline state machine for one already-bound Realtime response; owns no transport. */
export class RealtimeAudioCollector {
  private chunks: Uint8Array[] = [];
  private size = 0;
  private stream: string | null = null;
  private state: 'collecting' | 'done' | Failure = 'collecting';

  private readonly responseId: string;
  private readonly maxWavBytes: number;

  constructor(responseId: string, maxWavBytes = MAX_PCM_WAV_BYTES) {
    this.responseId = responseId;
    this.maxWavBytes = maxWavBytes;
    if (!responseId) throw new Error('response_id_required');
  }

  private fail(code: Failure): never {
    this.chunks = [];
    this.state = code;
    throw new Error(code);
  }

  event(value: unknown): void {
    if (this.state !== 'collecting') throw new Error(this.state === 'done' ? 'already_done' : this.state);
    if (!value || typeof value !== 'object' || Array.isArray(value)) this.fail('invalid_event');
    const event = value as Record<string, unknown>;
    if (event.type === 'error') this.fail('transport_error');
    if (event.type === 'response.output_audio.delta') {
      if (typeof event.response_id !== 'string') this.fail('invalid_event');
      if (event.response_id !== this.responseId) return;
      if (typeof event.item_id !== 'string' || !event.item_id || !Number.isSafeInteger(event.output_index) ||
          (event.output_index as number) < 0 || !Number.isSafeInteger(event.content_index) || (event.content_index as number) < 0 ||
          typeof event.delta !== 'string' || !event.delta || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(event.delta))
        this.fail('invalid_audio');
      const key = JSON.stringify([event.item_id, event.output_index, event.content_index]);
      if (this.stream !== null && this.stream !== key) this.fail('invalid_event');
      this.stream = key;
      // Include the eventual WAV header before allocating decoded bytes.
      const length = event.delta.length / 4 * 3 - (event.delta.endsWith('==') ? 2 : event.delta.endsWith('=') ? 1 : 0);
      if (this.size + length + PCM_WAV_HEADER_BYTES > this.maxWavBytes) this.fail('size_limit');
      let raw: string;
      try { raw = atob(event.delta); } catch { return this.fail('invalid_audio'); }
      if (btoa(raw) !== event.delta) this.fail('invalid_audio');
      const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
      this.chunks.push(bytes);
      this.size += bytes.length;
    } else if (event.type === 'response.done') {
      if (!event.response || typeof event.response !== 'object' || Array.isArray(event.response)) this.fail('invalid_event');
      const response = event.response as Record<string, unknown>;
      if (typeof response.id !== 'string') this.fail('invalid_event');
      if (response.id !== this.responseId) return;
      if (response.status !== 'completed') this.fail('response_failed');
      if (!this.size || this.size % 2) this.fail('invalid_audio');
      this.state = 'done';
    }
  }

  timeout(): never { return this.fail('timeout'); }
  transportError(): never { return this.fail('transport_error'); }

  wav(): ArrayBuffer {
    if (this.state === 'collecting') return this.fail('incomplete');
    if (this.state !== 'done') throw new Error(this.state);
    const pcm = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) { pcm.set(chunk, offset); offset += chunk.length; }
    return pcmWav([pcm]);
  }
}
