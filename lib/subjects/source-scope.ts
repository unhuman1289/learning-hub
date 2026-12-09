export type SourceScope = 'notebook' | 'supplemental';

export const sourceScopeCapability = 'source-scope-v1';
export const notebookOnlyLabel = 'Chỉ dùng tài liệu đã gắn với sổ này';
export const sourceHoldMessage = 'Sổ chưa có tài liệu để soạn bài';

export function isSourceScope(value: unknown): value is SourceScope {
  return value === 'notebook' || value === 'supplemental';
}

const englishMaterial = /(?:(?:\d+|one|two|three|all) )?(?:notebook )?(?:documents?|docs?|textbooks?|reports?|files?|materials?|sources?|references?|notes?|texts?|books?)/.source;
const germanMaterial = /(?:(?:\d+|ein|eine|zwei|drei|alle) )?(?:Dokument(?:e|en)?|Bericht(?:e|en)?|Unterlagen|Material(?:ien)?|Quellen?|Notizen|Datei(?:en)?|Texte?|Buch|Bücher)/.source;
const vietnameseMaterial = /(?:(?:\d+|một|hai|ba|mọi|các|những) )?(?:tài liệu|văn bản|báo cáo|nguồn|giáo trình|sách|tệp)/.source;
const englishDeterminer = /(?:my|our|these|those|the|this) /.source;
const germanDeterminer = /(?:meine|unsere|diese|die|das|den) /.source;
const englishNotebook = / (?:in|from|attached to) (?:my|this|the) notebook/.source;
const germanNotebook = / (?:in|aus) (?:diesem|meinem|dem) (?:Notizbuch|Heft)/.source;
const englishSource = `(?:${englishDeterminer}${englishMaterial}(?:${englishNotebook})?|${englishMaterial}${englishNotebook})`;
const germanSource = `(?:${germanDeterminer}${germanMaterial}(?:${germanNotebook})?|${germanMaterial}${germanNotebook})`;
const vietnameseSource = `${vietnameseMaterial} (?:này|đó|của tôi|của mình|của sổ(?: này)?|trong sổ(?: này)?|(?:đã )?gắn với sổ(?: này)?)`;

const englishUse = /(?:please )?(?:use|read|summari[sz]e|cite|consult|refer to|draw on)/.source;
const germanUse = /(?:bitte )?(?:nutze[n]?|verwende[n]?|benutze[n]?|fasse[n]?|lies|lese[n]?|zitiere[n]?)/.source;
const vietnameseUse = /(?:dùng|sử dụng|đọc|tóm tắt|tham khảo|lấy|trích dẫn)/.source;
const englishOnly = /(?:only|solely|exclusively)/.source;
const germanOnly = /(?:nur|ausschließlich|ausschliesslich|exklusiv|lediglich)/.source;
const vietnameseOnly = /chỉ(?: duy nhất)?/.source;
const germanVerbEnd = /(?: nutzen| verwenden| benutzen| lesen| zitieren| zusammenfassen)?/.source;

const englishOutside = /(?:outside|external|other|additional) (?:sources?|materials?|references?|documents?)/.source;
const germanOutside = /(?:extern|ander|weiter)\p{L}* (?:quellen?|unterlagen|materialien|dokumente)/u.source;
const vietnameseOutside = /(?:nguồn|tài liệu) (?:bên ngoài|ngoài(?: sổ)?|khác|bổ sung)/.source;

const whole = (pattern: string) => new RegExp(`^(?:${pattern})$`, 'iu');

// Match direct source commands. Requiring a complete clause keeps a restriction
// on a lesson, time period or document section from becoming notebook policy.
const directOnly = [
  whole(`${englishUse} ${englishOnly} ${englishSource}|(?:please )?${englishOnly} (?:use|consult|cite|refer to|draw on) ${englishSource}`),
  whole(`${germanUse} ${germanOnly} ${germanSource}(?: zusammen)?|(?:bitte )?${germanOnly} ${germanSource}${germanVerbEnd}`),
  whole(`(?:hãy )?(?:${vietnameseOnly} ${vietnameseUse}|${vietnameseUse} ${vietnameseOnly}) ${vietnameseSource}`),
];
const directUse = [
  whole(`${englishUse} ${englishSource}`),
  whole(`${germanUse} ${germanSource}(?: zusammen)?`),
  whole(`(?:hãy )?${vietnameseUse} ${vietnameseSource}`),
];
const onlyThese = /^(?:nothing else|nichts anderes|không dùng gì khác)$/iu;
const excludeOutside = [
  whole(`(?:please )?(?:no|without|(?:do not|don't|never) (?:use|consult|include|cite)) (?:any )?${englishOutside}`),
  whole(`(?:bitte )?(?:(?:(?:nutze[n]?|verwende[n]?|benutze[n]?) )?(?:keine|ohne) ${germanOutside}|${germanUse} ${germanOutside} nicht)`),
  whole(`(?:không|đừng) (?:được )?${vietnameseUse} ${vietnameseOutside}`),
];
// A complete style command can sit next to a source command. An unknown
// clause could qualify its scope, so a comma alone proves no independence.
const styleCommands = [
  /^(?:please )?(?:keep (?:it|the explanation) (?:simple|short|brief)|explain (?:simply|in plain language)|write in short sentences)$/iu,
  /^(?:bitte )?(?:halte es (?:einfach|kurz)|erkläre es (?:einfach|kurz|verständlich)|schreibe in kurzen sätzen)$/iu,
  /^(?:hãy )?(?:giải thích (?:đơn giản|ngắn gọn|dễ hiểu)|(?:viết|trình bày) ngắn gọn)$/iu,
];

// An outside-source mention without a clear prohibition can qualify an apparent
// restriction elsewhere in the input. Leave such cases to the checkbox.
const outsideMention = new RegExp(`(?<!\\p{L})(?:${englishOutside}|${germanOutside}|${vietnameseOutside})(?!\\p{L})`, 'iu');
const nonexclusive = [
  new RegExp(`^(?:please )?(?:(?:do not|don't) (?:use |consult )?|not )(?:only|just|solely|exclusively|limited to|restricted to) (?:use )?(?:${englishDeterminer})?${englishMaterial}(?!\\p{L})`, 'iu'),
  new RegExp(`^(?:${germanUse} )?nicht (?:${germanOnly}|beschränkt auf) (?:${germanDeterminer})?${germanMaterial}(?!\\p{L})`, 'iu'),
  new RegExp(`^(?:(?:${vietnameseUse} )?không (?:chỉ|giới hạn(?: (?:ở|trong))?)|đừng chỉ) (?:${vietnameseUse} )?${vietnameseMaterial}(?!\\p{L})`, 'iu'),
];

function matches(patterns: RegExp[], input: string): boolean {
  return patterns.some(pattern => pattern.test(input));
}

function restrictsSources(clause: string): boolean {
  return matches(directOnly, clause) || matches(excludeOutside, clause);
}

/** A suggestion on input. Persisted choices, never prompt contents, authorize a job. */
export function detectNotebookOnly(text: string): boolean {
  const sentences = text.normalize('NFC').replaceAll('’', "'").split(/[.!?;\n]+/u)
    .map(sentence => sentence.trim().replace(/\s+/gu, ' ')).filter(Boolean);
  const clauses = sentences.map(sentence => sentence.split(/[,—]/u).map(clause => clause.trim()));
  const restricted = clauses.some((parts, index) =>
    (parts.some(restrictsSources) && parts.every(clause => restrictsSources(clause) || matches(styleCommands, clause))) ||
    (onlyThese.test(sentences[index + 1] ?? '') && matches(directUse, sentences[index])),
  );
  return restricted && !clauses.flat().some(clause =>
    matches(nonexclusive, clause) || (outsideMention.test(clause) && !matches(excludeOutside, clause)),
  );
}
