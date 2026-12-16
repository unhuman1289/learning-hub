export const localFractionConsentKey='localFractionNotebookConsent';

// Activation state is deployment-local, never backup data. Retain all other
// valid preferences as-is; do not copy opaque malformed preferences to exports.
export function withoutLocalFractionConsent(value) {
  if(typeof value!=='string') return '{}';
  try {
    const preferences=JSON.parse(value);
    if(!preferences||typeof preferences!=='object'||Array.isArray(preferences)) return '{}';
    if(!Object.hasOwn(preferences,localFractionConsentKey)) return value;
    delete preferences[localFractionConsentKey];
    return JSON.stringify(preferences);
  } catch {
    return '{}';
  }
}
