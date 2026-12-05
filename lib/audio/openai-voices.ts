export const OPENAI_SPEECH_MODEL = 'gpt-4o-mini-tts-2025-12-15';
export const OPENAI_VOICE_PREFIX = 'openai:' + OPENAI_SPEECH_MODEL + ':';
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
