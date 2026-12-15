export type WitnessFields = {
  decisions: readonly string[];
  evidence: string;
};

/** Both fields travel as one answer and are committed in the same attempt. */
export function readWitnessAnswer(answer: string): [decision: string, evidence: string] | null {
  try {
    const fields: unknown = JSON.parse(answer);
    if (Array.isArray(fields) && fields.length === 2 &&
      typeof fields[0] === 'string' && typeof fields[1] === 'string')
      return [fields[0], fields[1]];
  } catch {
    // Older clients and pasted explanations may supply plain text.
  }
  return null;
}
