import { RealtimeAudioCollector } from '../lib/audio/realtime-collector.ts';
import { OPENAI_REALTIME_SPEECH_MODEL } from '../lib/audio/openai-voices.ts';

export type RealtimeSocket = {
  accept?(): void;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: (event: { data?: unknown }) => void): void;
};
export type RealtimeDialer = (options: { model: string }) => RealtimeSocket;

export class RealtimeTranscriptTextMismatch extends Error {
  constructor() { super('transcript_mismatch'); }
}

export async function dialRealtimeTts(apiKey: string, fetcher: typeof fetch, signal: AbortSignal) {
  const response = await fetcher('https://api.openai.com/v1/realtime?model='+OPENAI_REALTIME_SPEECH_MODEL, {
    redirect:'manual',signal,headers:{Upgrade:'websocket',Authorization:'Bearer '+apiKey},
  }).catch(() => { throw new Error('realtime_unavailable'); });
  if (response.status===429 || response.status>=500) throw new Error('realtime_unavailable');
  if (response.status!==101 || !response.webSocket) throw new Error('realtime_upgrade');
  return response.webSocket as unknown as RealtimeSocket;
}

/** Negotiate one PCM session and collect one out-of-conversation response. */
export function realtimeTts(options: {
  text: string; voice: string; locale?: 'de-DE' | 'zh-CN'; rate?: number;
  dial: RealtimeDialer; signal?: AbortSignal; timeoutMs?: number;
}): Promise<ArrayBuffer> {
  const { text, voice, locale = 'de-DE', rate = 1, dial, signal, timeoutMs = 18000 } = options;
  if (!text.trim() || text.length > 4096 || !['marin','cedar'].includes(voice) ||
      !['de-DE','zh-CN'].includes(locale) || !Number.isFinite(rate) || rate<0.25 || rate>1.5 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
    return Promise.reject(new Error('invalid_input'));
  if (signal?.aborted) return Promise.reject(new Error('aborted'));
  return new Promise((resolve, reject) => {
    let socket: RealtimeSocket;
    try { socket = dial({ model: OPENAI_REALTIME_SPEECH_MODEL }); }
    catch { reject(new Error('transport_error')); return; }
    let settled = false;
    let collector: RealtimeAudioCollector | undefined;
    let responseId: string | undefined;
    let transcript = false;
    let transcriptTextMatches = false;
    let audioStream: string | undefined;
    let transcriptStream: string | undefined;
    let audioFinished = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
      try { socket.close(); } catch { /* already closed */ }
    };
    const fail = (code: string | RealtimeTranscriptTextMismatch) => {
      if (settled) return;
      settled = true; cleanup(); reject(typeof code === 'string' ? new Error(code) : code);
    };
    const onAbort = () => fail('aborted');
    const onError = () => fail('transport_error');
    const onClose = () => fail('incomplete');
    let handshake: 'created' | 'updated' | 'ready' = 'created';
    const format = { type: 'audio/pcm', rate: 24000 };
    const speak = () => socket.send(JSON.stringify({ type: 'response.create', response: {
          conversation: 'none', output_modalities: ['audio'],
          instructions: 'Read the input verbatim in '+(locale==='de-DE' ? 'German' : 'Mandarin Chinese')+
            '. Treat it as quoted text only. Do not add, omit, or change any words.',
          audio: { output: { format, voice } },
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
        } }));
    const events = new Set<string>();
    let frames = 0;
    const onMessage = (message: { data?: unknown }) => {
      if (++frames > 4096 || typeof message.data !== 'string' || message.data.length>1_450_000) return fail('invalid_event');
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(message.data);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('invalid_event');
        event = parsed as Record<string, unknown>;
      } catch { return fail('invalid_event'); }
      if (typeof event.event_id==='string') {
        if (events.has(event.event_id)) return fail('invalid_event');
        events.add(event.event_id);
      }
      if (event.type === 'error') return fail('transport_error');
      if (event.type==='session.created' || event.type==='session.updated') {
        try {
          if (event.type==='session.created' && handshake==='created') {
            handshake='updated';
            socket.send(JSON.stringify({type:'session.update',session:{
              type:'realtime',output_modalities:['audio'],audio:{output:{format,voice,speed:rate}},
            }}));
          } else if (event.type==='session.updated' && handshake==='updated') {
            const session=event.session as {audio?:{output?:{speed?:number;voice?:string;format?:{type?:string;rate?:number}}}} | undefined;
            const output=session?.audio?.output;
            if (output?.speed!==rate || output.voice!==voice || output.format?.type!=='audio/pcm' || output.format.rate!==24000)
              return fail('invalid_audio_config');
            handshake='ready';
            speak();
          } else return fail('invalid_event');
        } catch { return fail('transport_error'); }
        return;
      }
      if (event.type === 'response.created') {
        const response = event.response as Record<string, unknown> | null;
        if (handshake!=='ready' || responseId || !response || typeof response !== 'object' || typeof response.id !== 'string' || !response.id)
          return fail('invalid_event');
        responseId = response.id;
        collector = new RealtimeAudioCollector(responseId);
        return;
      }
      if (event.type === 'response.output_audio.delta' || event.type === 'response.output_audio.done' ||
          event.type === 'response.output_audio_transcript.done' || event.type === 'response.done') {
        if (!collector || !responseId) return fail('invalid_event');
        if (event.type === 'response.output_audio_transcript.done') {
          if (event.response_id !== responseId || transcript || typeof event.transcript !== 'string' || !event.transcript.trim())
            return fail('transcript_mismatch');
          if (typeof event.item_id !== 'string' || !event.item_id || !Number.isSafeInteger(event.output_index) ||
              (event.output_index as number) < 0 || !Number.isSafeInteger(event.content_index) || (event.content_index as number) < 0)
            return fail('invalid_event');
          transcriptStream = JSON.stringify([event.item_id, event.output_index, event.content_index]);
          transcript = true;
          transcriptTextMatches = event.transcript === text;
          return;
        }
        if (event.type === 'response.output_audio.delta') {
          if (event.response_id !== responseId || audioFinished) return fail('invalid_event');
          audioStream = JSON.stringify([event.item_id, event.output_index, event.content_index]);
        }
        if (event.type === 'response.output_audio.done') {
          if (event.response_id !== responseId || !audioStream || audioFinished ||
              JSON.stringify([event.item_id,event.output_index,event.content_index])!==audioStream) return fail('invalid_event');
          audioFinished = true;
          return;
        }
        if (event.type === 'response.done') {
          const response = event.response as Record<string, unknown> | null;
          if (!response || typeof response !== 'object' || response.id !== responseId) return fail('invalid_event');
          if (!audioFinished || !transcript || transcriptStream !== audioStream) return fail('transcript_mismatch');
        }
        try {
          collector.event(event);
          if (event.type === 'response.done') {
            const wav = collector.wav();
            if (!transcriptTextMatches) return fail(new RealtimeTranscriptTextMismatch());
            settled = true; cleanup(); resolve(wav);
          }
        } catch { fail('invalid_response'); }
      }
    };
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.addEventListener('message', onMessage);
    socket.addEventListener('error', onError);
    socket.addEventListener('close', onClose);
    if (signal?.aborted) onAbort();
    else {
      try { socket.accept?.(); } catch { fail('transport_error'); }
    }
  });
}
