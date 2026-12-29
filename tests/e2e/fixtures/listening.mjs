export const LISTENING_LESSON = 'les_00000000000000000007';
export const DICTATION_RETRY_LESSON = 'les_00000000000000000010';
export const TRANSCRIPT_LIFECYCLE_LESSON = 'les_00000000000000000017';
export const WAV_SECONDS = 26;
export const WAV_BYTES = 44 + WAV_SECONDS * 24_000 * 2;
export const WAV_LESSONS = [
  { id: 'les_00000000000000000011', rate: 0.8, hash: '4'.repeat(64) },
  { id: 'les_00000000000000000012', rate: 0.9, hash: '5'.repeat(64) },
];
// Independent progress on the same synthetic PCM objects.
export const FRAMED_WAV_LESSONS = WAV_LESSONS.map((lesson, i) => ({
  ...lesson, id: ['les_00000000000000000921', 'les_00000000000000000922'][i],
}));
export const VOICE_HASHES = { f: '1'.repeat(64), m: '2'.repeat(64), next: '3'.repeat(64) };
export const TRANSCRIPT = 'Guten Morgen.';
export const AUDIO = {
  lang: 'de-DE', rate: 1, maxPlays: 2, transcript: 'after_answer',
  lines: [{ speaker: 'a', text: TRANSCRIPT }],
};
export const ASSISTED_LESSONS = [
  { id: 'les_00000000000000000008', mode: 'per-item', level: 'slow' },
  { id: 'les_00000000000000000009', mode: 'whole-lesson', level: 'extra' },
];

export const HELP_PANEL_LISTENING_LESSON = { id: 'les_00000000000000000016', mode: 'whole-lesson' };
export const KEYBOARD_LISTENING_LESSONS = [
  { id: 'les_00000000000000000013', mode: 'whole-lesson' },
  { id: 'les_00000000000000000014', mode: 'whole-lesson', level: 'extra' },
];
