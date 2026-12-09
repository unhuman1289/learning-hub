import type { AudioSpec } from '../contracts/lesson-package-v3.ts';

export const QA_VERSION = 'de-listen-v1';
export const SUNSET = '2026-12-16T00:00:00Z';
export const LINE = 'Lena trinkt morgens einen Tee mit Honig.';
export const audioSpec = {
  lang: 'de-DE', lines: [{ speaker: 'a', text: LINE }], rate: 0.8, maxPlays: 3, transcript: 'after_answer',
} satisfies AudioSpec;

export const fixture = {
  line: LINE,
  prompt: 'Lena uống gì vào buổi sáng?',
  choices: [{ id: 'a', text: 'Kaffee' }, { id: 'b', text: 'Tee' }, { id: 'c', text: 'Saft' }],
  key: 'b',
  hints: ['Lắng nghe từ ngay sau “einen”.', 'Cô ấy uống một loại đồ uống có mật ong.'],
  solution: 'Lena uống trà với mật ong. “Tee” nghĩa là trà.',
  maxPlays: audioSpec.maxPlays,
} as const;

export type PreviewFixture = {
  line: string;
  prompt: string;
  choices: readonly { id: string; text: string }[];
  key: string;
  hints: readonly string[];
  solution: string;
  maxPlays: number;
};

export const initialPreview = { choice: '', checked: false, plays: 0, hints: 0 };
type PreviewAction = { type: 'choose'; choice: string } | { type: 'check' | 'hint' | 'played' | 'slow' };

export function previewReducer(state: typeof initialPreview, action: PreviewAction, item: Pick<PreviewFixture, 'hints' | 'maxPlays'> = fixture) {
  switch (action.type) {
    case 'choose': return { ...state, choice: action.choice, checked: false };
    case 'check': return state.choice ? { ...state, checked: true } : state;
    case 'hint': return { ...state, hints: Math.min(item.hints.length, state.hints + 1) };
    case 'played': {
      const plays = state.plays + 1;
      return { ...state, plays, hints: plays >= item.maxPlays ? Math.max(1, state.hints) : state.hints };
    }
    case 'slow': return { ...state, hints: Math.max(1, state.hints) };
  }
}
