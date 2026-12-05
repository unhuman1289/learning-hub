export function criterionIdentity(name: string) {
  return name.normalize('NFC').replace(/\s+/gu, ' ').trim().replace(/[\p{P}\p{S}]+$/gu, '').trim().toLowerCase();
}

/** Indices of criteria without a usable, unique identity within their item. */
export function ambiguousCriteria(rubric: readonly { criterion: string }[]) {
  const seen = new Set<string>();
  return rubric.flatMap(({ criterion }, index) => {
    const identity = criterionIdentity(criterion);
    if (!identity || seen.has(identity)) return [index];
    seen.add(identity);
    return [];
  });
}
