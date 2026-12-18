import { OPENAI_REALTIME_VOICE_PREFIX } from './openai-voices.ts';

// Hash the synthesis instructions, with an ordered pair of voices for speakers a and b.
export const AUDIO_HASH = /^[a-f0-9]{64}$/;

export function audioVariantInput(audio, pair, variant) {
  const other = variant === 'f' ? 'm' : 'f';
  const solo = audio.lines.every(line => line.speaker === audio.lines[0].speaker);
  const voices = [pair[variant], pair[solo ? variant : other]];
  const lines = audio.lines.map(({ speaker, text }) => [speaker, text]);
  const input = [audio.lang, JSON.stringify(voices), audio.rate, JSON.stringify(lines)].join('|')
    + ([pair.f,pair.m].every(voice=>voice.startsWith(OPENAI_REALTIME_VOICE_PREFIX)) ? '|pcm-wav-24000-v1'
      : pair.f.startsWith('openai:') && pair.m.startsWith('openai:') ? '|aac-adts-v1' : '');
  return { voices, input };
}

export async function audioVariant(audio, pair, variant) {
  const { voices, input } = audioVariantInput(audio, pair, variant);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return { voices, hash };
}
