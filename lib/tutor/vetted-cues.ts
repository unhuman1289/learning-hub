// These exact teaching cues were checked against this modal-verb exercise.
// Authored hints and provider labels are not evidence of instructional content.
const modalVerbPrompt = 'Sửa câu: Lena kann heute Suppe kocht.';
const modalVerbCues = [
  'Sau Modalverb, động từ cuối câu ở dạng nào?',
  'Đặt động từ chính ở dạng nguyên mẫu cuối câu.',
  'Put the main verb at the end in its infinitive form.',
  '把主要动词原形放在句末。',
  'Setze das Vollverb im Infinitiv ans Ende.',
  'Setze den Infinitiv ans Satzende.',
] as const;

export function vettedTutorCues(prompt: unknown, input: unknown): readonly string[] {
  return input === 'short' && prompt === modalVerbPrompt ? modalVerbCues : [];
}
