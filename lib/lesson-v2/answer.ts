import type { LessonItemAny } from '../contracts/lesson-package-v3.ts';

export function parseStructuredAnswer(answer: string): unknown {
  try { return JSON.parse(answer); } catch { return null; }
}

export function hasLessonAnswer(input: LessonItemAny['input'], answer: string, starter?: string | null) {
  if (input === 'code') return !!answer.trim() && answer !== starter;
  if (input === 'short' || input === 'long') return !!answer.trim();
  if (input === 'choice') return !!answer.trim() && answer.trim() !== '[]';
  const value = parseStructuredAnswer(answer);
  const entries = input === 'match' && value && typeof value === 'object' && !Array.isArray(value)
    ? Object.values(value) : Array.isArray(value) ? value : [];
  return entries.some(entry => typeof entry === 'string' && !!entry.trim());
}

/** The reader and its review count the same eligible work, independent of feedback or help. */
export function hasReaderAnswer(
  item: { input: LessonItemAny["input"]; attachment: LessonItemAny["attachment"]; starter?: string; flag?: string | null },
  value?: { answer: string; attachmentIds?: string[] },
  confirmedPhotoIds = value?.attachmentIds ?? [],
) {
  return item.flag !== "item_void" && !!value &&
    ((item.attachment !== "none" && !!value.attachmentIds?.some(id => confirmedPhotoIds.includes(id))) ||
      hasLessonAnswer(item.input, value.answer, item.starter));
}
