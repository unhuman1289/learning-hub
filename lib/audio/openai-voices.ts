export const OPENAI_SPEECH_MODEL = 'gpt-4o-mini-tts-2025-12-15';
export const OPENAI_VOICE_PREFIX = 'openai:' + OPENAI_SPEECH_MODEL + ':';
export const OPENAI_REALTIME_SPEECH_MODEL = 'gpt-realtime-2.1-mini';
export const OPENAI_REALTIME_VOICE_PREFIX = 'openai:' + OPENAI_REALTIME_SPEECH_MODEL + ':';
const realtimeVoices = { f: OPENAI_REALTIME_VOICE_PREFIX + 'marin', m: OPENAI_REALTIME_VOICE_PREFIX + 'cedar' };
export const openAiRealtimeLanguageVoices = { 'de-DE': realtimeVoices, 'zh-CN': realtimeVoices };
export const legacySpeechRetired = (now = Date.now()) => now >= Date.UTC(2027,0,6);
const voices = { f: OPENAI_VOICE_PREFIX + 'marin', m: OPENAI_VOICE_PREFIX + 'cedar' };
export const openAiGermanVoices = {
  'de-DE': voices,
};
export const openAiLanguageVoices = {
  ...openAiGermanVoices,
  'en-US': voices,
  'zh-CN': voices,
  'vi-VN': voices,
};
