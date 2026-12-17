import { z } from 'zod/v4';

export const itemKind = z.enum(['choice', 'short', 'long', 'cloze', 'order', 'code', 'table', 'label', 'match']);
export type ItemKind = z.infer<typeof itemKind>;
export const itemKindsInput = z.array(itemKind).min(1).max(itemKind.options.length)
  .refine(kinds => new Set(kinds).size === kinds.length);

export const isMathFramework = (framework?: string) => framework === 'vn-gdpt-2018-toan';

export function itemPolicy(framework?: string): { kinds: ItemKind[]; minimum: number; codeKnowledge: boolean } {
  if (framework && /-(cefr|hsk)$/.test(framework))
    return { kinds: ['choice', 'short', 'long', 'cloze', 'order'], minimum: 1, codeKnowledge: false };
  if (framework === 'rust-core' || framework === 'python-core')
    return { kinds: ['choice', 'short', 'cloze', 'order', 'code'], minimum: 2, codeKnowledge: true };
  if (framework && /^vn-gdpt-2018-(toan|khtn|sinh|ly|hoa)$/.test(framework))
    return { kinds: ['choice', 'short', 'long', 'cloze', 'table', 'label'], minimum: 2, codeKnowledge: true };
  return { kinds: ['choice', 'short', 'long'], minimum: 1, codeKnowledge: true };
}

/** Closed formats become typed responses when the whole lesson uses rubrics. */
export function wholeLessonItemKinds(kinds: readonly ItemKind[], minimum: number): ItemKind[] {
  const open = kinds.filter(kind => kind === 'short' || kind === 'long' || kind === 'code');
  for (const kind of ['short', 'long'] as const) {
    if (open.length >= minimum) break;
    if (!open.includes(kind)) open.push(kind);
  }
  return open;
}

export const managedExactItemKeys = [['choice', 'choice'], ['short', 'numeric']] as const;
export const managedOpenItemKinds = ['short', 'long', 'code'] as const;

export function managedItemFormats(allowed: readonly ItemKind[], framework?: string) {
  const exact = managedExactItemKeys.filter(([input]) => allowed.includes(input));
  const open = managedOpenItemKinds.filter(input => allowed.includes(input));
  // A numeric short answer and a rubric short answer count as the same input kind.
  const distinct = new Set([...exact.map(([input]) => input), ...open]);
  if (exact.length && open.length && distinct.size >= itemPolicy(framework).minimum)
    return { exact, open };
}

export function listeningLanguage(framework?: string) {
 switch(framework){
  case 'de-cefr': return 'de-DE';
  case 'zh-hsk': return 'zh-CN';
  case 'en-cefr': return 'en-US';
  default: return undefined;
 }
}
