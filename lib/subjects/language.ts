/** Migration 0007's canonical Deutsch track is the only implicit language notebook. */
export function legacyGermanWithoutIntent(subject: {learning_purpose?: unknown; legacy_track?: unknown}) {
  return subject.learning_purpose == null && subject.legacy_track === 'Deutsch';
}
