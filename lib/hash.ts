// Shared hashing and ID helpers. Stored IDs and replay hashes depend on these exact formats.
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

/** prefix + 20 random hex characters, e.g. les_0123456789abcdef0123. */
export function randomId(prefix: string) {
  return prefix + hex(crypto.getRandomValues(new Uint8Array(10)));
}

/** A skill created from a key keeps the same ID wherever it is first written. */
export async function skillIdForKey(subjectId: string, key: string) {
  return 'sk_' + (await sha256Hex(subjectId + ':key:' + key)).slice(0, 20);
}

export async function errorPatternId(skillId: string, labelNorm: string) {
  return 'err_' + (await sha256Hex(skillId + ':' + labelNorm)).slice(0, 20);
}
