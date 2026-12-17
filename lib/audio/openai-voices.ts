export const OPENAI_SPEECH_MODEL = 'gpt-4o-mini-tts-2025-12-15';
export const OPENAI_VOICE_PREFIX = 'openai:' + OPENAI_SPEECH_MODEL + ':';
export const OPENAI_REALTIME_SPEECH_MODEL = 'gpt-realtime-2.1-mini';
export const OPENAI_REALTIME_VOICE_PREFIX = 'openai:' + OPENAI_REALTIME_SPEECH_MODEL + ':';
const realtimeVoices = { f: OPENAI_REALTIME_VOICE_PREFIX + 'marin', m: OPENAI_REALTIME_VOICE_PREFIX + 'cedar' };
export const openAiRealtimeLanguageVoices = { 'de-DE': realtimeVoices, 'zh-CN': realtimeVoices };
export function listeningSpeech({ languagePlan, goalV1, ttsEnabled, subjectId, realtimeIds }: {
  languagePlan: boolean;
  goalV1: boolean;
  ttsEnabled: boolean;
  subjectId?: string;
  realtimeIds?: string;
}): 'pilot' | 'standard' | null {
  if (!ttsEnabled || goalV1) return null;
  // The language-plan context filters the Realtime voice map to the notebook locale.
  if (languagePlan && subjectId && realtimeIds?.split(',').some(id => id.trim() === subjectId)) return 'pilot';
  return 'standard';
}

const voices = { f: OPENAI_VOICE_PREFIX + 'marin', m: OPENAI_VOICE_PREFIX + 'cedar' };

// Keep the admitted voice pair in the lease so saved AAC remains reusable.
export function realtimeSynthesisVoice(voice: string) {
  if (voice === voices.f || voice === voices.m)
    return OPENAI_REALTIME_VOICE_PREFIX + voice.slice(OPENAI_VOICE_PREFIX.length);
  return voice === realtimeVoices.f || voice === realtimeVoices.m ? voice : null;
}

export function realtimeSynthesisPair(pair: { f: string; m: string }) {
  const f = realtimeSynthesisVoice(pair.f), m = realtimeSynthesisVoice(pair.m);
  return f && m && f !== m ? { f, m } : null;
}

export const openAiGermanVoices = {
  'de-DE': voices,
};
export const openAiLanguageVoices = {
  ...openAiGermanVoices,
  'en-US': voices,
  'zh-CN': voices,
  'vi-VN': voices,
};
