export type SourceScope = 'notebook' | 'supplemental';

export const sourceScopeCapability = 'source-scope-v1';
export const notebookOnlyLabel = 'Chỉ dùng tài liệu đã gắn với sổ này';
export const sourceHoldMessage = 'Sổ chưa có tài liệu để soạn bài';

export function isSourceScope(value: unknown): value is SourceScope {
  return value === 'notebook' || value === 'supplemental';
}

const only = /(?:\b(?:only|solely|exclusively|nur|exklusiv|ausschließlich|lediglich|ausschliesslich)\b|(?<!\p{L})chỉ(?:\s+duy\s+nhất)?(?!\p{L}))/iu;
const negatedOnly = /(?:\b(?:(?:not|don't) (?:only|just|merely|solely|exclusively|limited to|restricted to)|nicht (?:nur|bloß|bloss|allein|ausschließlich|ausschliesslich|beschränkt auf))\b|(?<!\p{L})không (?:chỉ|những|giới hạn(?: (?:ở|trong))?|bó buộc(?: trong)?)(?!\p{L}))/giu;
const material = /(?:\b(?:documents?|docs?|textbooks?|reports?|files?|materials?|sources?|references?|texts?|books?|dokument(?:e|en|s)?|bericht(?:e|en|s)?|unterlagen|material(?:ien)?|quelle[n]?|datei(?:en)?|texte?|buch|bücher[n]?)\b|(?<!\p{L})(?:tài liệu|văn bản|báo cáo|nguồn|giáo trình|sách|tệp)(?!\p{L}))/iu;
const excludesOutsideSources = /(?:\b(?:no|without|(?:do not|don't|never) (?:use|consult|include|cite)) (?:any )?(?:outside|external|other|additional) (?:sources?|materials?|references?)\b|\b(?:keine|ohne) (?:weitere[n]?|externe[n]?|andere[n]?) (?:Quellen|Unterlagen|Materialien)\b|(?<!\p{L})không (?:được )?(?:dùng|sử dụng|lấy|tham khảo) (?:nguồn|tài liệu) (?:bên ngoài|ngoài|khác|bổ sung)(?!\p{L}))/iu;

// Affirmative directives are anchored to a clause so "do not use external
// sources" cannot match the shorter permission "use external sources".
const outsidePermissions = [
  /^(?:please )?(?:you (?:may|can|should) )?(?:also )?(?:(?:use|consult|include|cite|draw on) (?:also |only )?|supplement with )(?:outside|external) (?:sources?|materials?|references?)\b|^(?:outside|external) (?:sources?|materials?|references?) (?:are|may be) (?:allowed|permitted|used)\b/iu,
  /^(?:bitte )?(?:(?:nutze[n]?|verwende[n]?|benutze[n]?) (?:sie )?(?:auch |zusätzlich |nur )?|(?:du darfst|sie dürfen) (?:auch |zusätzlich )?)extern\p{L}* (?:quellen?|unterlagen|materialien)\b|^extern\p{L}* (?:quellen?|unterlagen|materialien) (?:sind (?:erlaubt|zulässig)|dürfen verwendet werden)\b/iu,
  /^(?:(?:bạn |hãy )?(?:có thể |được phép )?(?:dùng|sử dụng|tham khảo|lấy|trích) (?:thêm |cả |chỉ )?|(?:cho phép|có thể) bổ sung )(?:(?:tài liệu|nguồn|nguồn tài liệu) (?:bên ngoài|ngoài sổ)|nguồn ngoài)(?!\p{L})|^(?:nguồn|tài liệu) (?:bên ngoài|ngoài sổ) (?:được phép|có thể) (?:dùng|sử dụng|tham khảo)(?!\p{L})/iu,
];
const prohibitedAfterSource = /^\s+(?:not\b|never\b|nicht\b|unter keinen Umständen\b|không(?!\p{L}))/iu;
const nothingElse = /^(?:nothing else|nichts anderes|không dùng gì khác)$/iu;

/** A suggestion on input. Persisted choices, never prompt contents, authorize a job. */
export function detectNotebookOnly(text: string): boolean {
  const sentences = text.normalize('NFC').replaceAll('’', "'").split(/[.!?;\n]+/u)
    .map(sentence => sentence.trim().replace(/\s+/gu, ' '));
  const clauses = sentences.flatMap(sentence =>
    sentence.split(/[,—]|(?:\b(?:but|however|aber|jedoch|sondern)\b|(?<!\p{L})(?:nhưng|tuy nhiên|mà còn)(?!\p{L}))/iu).map(clause => clause.trim()),
  );
  // If competing directives explicitly allow external material, leave the
  // default neutral. An explicit checkbox or request override is separate.
  if (clauses.some(clause => outsidePermissions.some(permission => {
    const match = permission.exec(clause);
    return match && !prohibitedAfterSource.test(clause.slice(match[0].length));
  }))) return false;
  if (sentences.some(sentence => excludesOutsideSources.test(sentence))) return true;
  if (clauses.some(clause => [...clause.matchAll(negatedOnly)]
    .some(match => material.test(clause.slice(match.index + match[0].length))))) return false;
  return sentences.some((sentence, index) => material.test(sentence) &&
    (only.test(sentence.replace(negatedOnly, '')) || nothingElse.test(sentences[index + 1] ?? '')));
}
