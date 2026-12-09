export type SourceScope = 'notebook' | 'supplemental';

export const sourceScopeCapability = 'source-scope-v1';
export const notebookOnlyLabel = 'Chỉ dùng tài liệu đã gắn với sổ này';
export const sourceHoldMessage = 'Sổ chưa có tài liệu để soạn bài';

export function isSourceScope(value: unknown): value is SourceScope {
  return value === 'notebook' || value === 'supplemental';
}

const only = /(?:\b(?:only|solely|exclusively|nur|exklusiv|ausschließlich|lediglich|ausschliesslich)\b|(?<!\p{L})chỉ(?:\s+duy\s+nhất)?(?!\p{L}))/iu;
const excludesOutsideSources = /(?:\b(?:no|without) (?:any )?(?:outside|external|other|additional) (?:sources?|materials?|references?)\b|\b(?:keine|ohne) (?:weitere[n]?|externe[n]?|andere[n]?) (?:Quellen|Unterlagen|Materialien)\b|(?<!\p{L})không (?:được )?(?:dùng|sử dụng|lấy|tham khảo) (?:nguồn|tài liệu) (?:ngoài|khác|bổ sung)(?!\p{L}))/iu;
const material = /(?:\b(?:documents?|docs?|textbooks?|reports?|files?|materials?|sources?|texts?|books?|dokument(?:e|en|s)?|bericht(?:e|en|s)?|unterlagen|material(?:ien)?|quelle[n]?|datei(?:en)?|texte?|buch|bücher[n]?)\b|(?<!\p{L})(?:tài liệu|văn bản|báo cáo|nguồn|giáo trình|sách|tệp)(?!\p{L}))/iu;

/** A suggestion on input. Persisted choices, never prompt contents, authorize a job. */
export function detectNotebookOnly(text: string): boolean {
  const sentences = text.normalize('NFC').split(/[.!?;\n]+/u).map(sentence => sentence.trim());
  return sentences.some((sentence, index) => excludesOutsideSources.test(sentence) ||
    material.test(sentence) && (only.test(sentence) ||
      /^(?:nothing else|nichts anderes|không dùng gì khác)$/iu.test(sentences[index + 1] ?? '')));
}
