import type { AudioSpec } from '../contracts/lesson-package-v3.ts';

export const QA_VERSION = 'zh-listen-v1';
export const LINE = '明天早上喝茶。';
export const audioSpec = {
  lang: 'zh-CN', lines: [{ speaker: 'a', text: LINE }], rate: 0.8, maxPlays: 3, transcript: 'after_answer',
} satisfies AudioSpec;

export const fixture = {
  line: LINE,
  prompt: 'Sáng mai sẽ uống gì?',
  choices: [{ id: 'a', text: '咖啡' }, { id: 'b', text: '茶' }, { id: 'c', text: '水' }],
  key: 'b',
  hints: ['Lắng nghe từ ngay sau “喝”.', 'Đó là một loại đồ uống pha từ lá.'],
  solution: 'Sáng mai sẽ uống trà. “茶” nghĩa là trà.',
  maxPlays: audioSpec.maxPlays,
} as const;
