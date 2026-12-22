import { audioInventory } from './audio-inventory.mjs';

// Offline, aggregate-only. A catalog row is evidence of a recorded reference,
// never a claim about current object presence or who wrote it.
function catalog(reader) {
  if (reader.get('SELECT query_only FROM pragma_query_only').query_only !== 1)
    throw Error('Read-only observations required');
  return reader.all(`
    WITH items AS (
      SELECT i.lesson_id,i.item_id,i.learner_id,i.subject_id,i.audio_hash_f,i.audio_hash_m,l.completed_at
      FROM lesson_items i JOIN learning_lessons l ON l.id=i.lesson_id AND l.user_id=i.learner_id
      WHERE i.stimulus='audio'
    ), slots AS (
      SELECT lesson_id,item_id,learner_id,subject_id,completed_at,'f' role,audio_hash_f hash FROM items
      UNION ALL
      SELECT lesson_id,item_id,learner_id,subject_id,completed_at,'m',audio_hash_m FROM items
    )
    SELECT v.hash,v.voice_role,v.object_key,v.object_version,v.byte_sha256,v.bytes,
      a.r2_key=v.object_key AND a.bytes=v.bytes AND d.byte_sha256=v.byte_sha256 AS consistent,
      s.lesson_id,s.item_id,s.completed_at,t.id attempt,t.status,su.created_at,su.graded_at,
      su.status submission_status,g.id grade
    FROM listening_original_voices v
    LEFT JOIN audio_assets a USING(hash)
    LEFT JOIN audio_asset_digests d USING(hash)
    LEFT JOIN slots s ON s.hash=v.hash AND s.role=v.voice_role
    LEFT JOIN attempts t ON t.lesson_id=s.lesson_id AND t.item_id=s.item_id AND t.learner_id=s.learner_id AND t.subject_id=s.subject_id
    LEFT JOIN submissions su ON su.id=t.submission_id AND su.learner_id=t.learner_id AND su.lesson_id=t.lesson_id
    LEFT JOIN grades g ON g.id=t.current_grade_id AND g.attempt_id=t.id
  `);
}

const version = v => JSON.stringify([v.object_key,v.object_version,v.voice_role]);
const evidence = v => JSON.stringify([version(v),v.hash,v.bytes,v.byte_sha256]);
const binding = v => JSON.stringify([evidence(v),v.lesson_id,v.item_id,v.attempt,v.consistent,
  v.completed_at,v.status,v.created_at,v.graded_at,v.submission_status,v.grade]);
const count = (rows, key) => new Set(rows.map(key)).size;
const canonicalTime = stamp => typeof stamp === 'string' && Number.isFinite(Date.parse(stamp)) &&
  new Date(stamp).toISOString() === stamp;

// Identifier counts do not require a complete ListeningCustodyReceipt.
// Field completeness does not verify the source or the bytes.
const text = value => typeof value === 'string' && value.trim().length > 0;
const digest = value => text(value) && /^[a-f0-9]{64}$/.test(value);
const role = r => ['f','m'].includes(r?.voice_role);
const hasVersion = r => role(r) && text(r.object_key) && text(r.object_version);
const originalEvidence = r => hasVersion(r) && r.scope === 'lesson-listening-extended' &&
  digest(r.hash) && digest(r.byte_sha256) && Number.isSafeInteger(r.bytes) && r.bytes > 0;
const archiveId = r => role(r) && text(r.archiveKey) && text(r.archiveVersion);
const voiceEvidence = r => archiveId(r) && originalEvidence(r);
const exportId = id => text(id?.environment) && text(id.deploymentId) && text(id.backupId) && digest(id.snapshotSha256);
const headerEvidence = r => r?.version === 1 && r.canonicalVersion === 'sorted-json-utf8-v1' &&
  exportId(r.identity) && r.identity.scope === 'learning-hub-original-listening' &&
  r.identity.format === 4 && canonicalTime(r.identity.exportedAt) && Array.isArray(r.voices);
const archive = r => JSON.stringify([r.archiveKey,r.archiveVersion,r.voice_role]);

// Optional arrays are explicitly supplied observations. Omitted sources stay
// unknown. No source augments the current catalog or establishes provenance.
export function audioObservations(reader, asOf, {
  restored, exports, previousWrites, prepared, writing,
} = {}) {
  const local = audioInventory(reader, asOf);
  const rows = catalog(reader);
  const current = new Set(rows.map(binding));
  const recorded = new Set(rows.filter(r => r.consistent).map(evidence));
  const linked = new Set(rows.filter(r => r.consistent && r.lesson_id !== null).map(evidence));
  const links = rows.filter(r => r.lesson_id !== null);
  const attempts = links.filter(r => r.attempt !== null);
  const recent = attempts.filter(r => r.status === 'graded' && r.grade && r.submission_status === 'graded' &&
    canonicalTime(r.created_at) && canonicalTime(r.graded_at) && r.created_at <= r.graded_at &&
    Date.parse(r.graded_at) <= +asOf && Date.parse(r.created_at) > +asOf - 168 * 3600000);
  const lessonPair = r => JSON.stringify([version(r),r.lesson_id]);
  const attemptPair = r => JSON.stringify([version(r),r.attempt]);
  const seen = new Map(), shared = new Set();
  for (const row of links) {
    const key = version(row);
    if (seen.has(key) && seen.get(key) !== row.lesson_id) shared.add(key);
    seen.set(key,row.lesson_id);
  }
  const other = restored && new Set(catalog(restored).map(binding));
  const differences = (a,b) => [...a].filter(k => !b.has(k)).length;
  const copies = exports?.flatMap(receipt => Array.isArray(receipt?.voices)
    ? receipt.voices.map(voice => ({voice,receipt})) : []);
  const archiveRows = copies?.filter(({voice}) => archiveId(voice));
  const exportLinks = archiveRows?.filter(({receipt}) => exportId(receipt.identity));
  const comparable = copies?.filter(({voice,receipt}) => headerEvidence(receipt) && voiceEvidence(voice));
  const comparableWrites = previousWrites?.filter(originalEvidence);
  const excluded = reader.get(`SELECT count(*) n FROM lesson_items i
    LEFT JOIN learning_lessons l ON l.id=i.lesson_id AND l.user_id=i.learner_id
    WHERE i.stimulus='audio' AND l.id IS NULL`);
  const knownWork = r => hasVersion(r) && r.referenceId;
  const distinctWork = list => list == null ? null :
    count(list.filter(knownWork), r => JSON.stringify([version(r),r.referenceId]));
  const unknownWork = list => list?.filter(r => !knownWork(r)).length ?? null;
  return {
    ...local,
    audioItemsWithoutMatchingLesson: excluded.n,
    recordedVersions: count(rows,version),
    femaleRecordedVersions: count(rows.filter(r => r.voice_role === 'f'),version),
    maleRecordedVersions: count(rows.filter(r => r.voice_role === 'm'),version),
    slotsWithoutRoleReceipt: local.femaleLinks + local.maleLinks -
      count(links,r => JSON.stringify([r.lesson_id,r.item_id,r.voice_role])),
    inconsistentReceipts: count(rows.filter(r => !r.consistent),version),
    versionsWithoutLessonLink: count(rows.filter(r => r.lesson_id === null),version),
    versionLessonPairs: count(links,lessonPair),
    versionAttemptPairs: count(attempts,attemptPair),
    openVersionLessonPairs: count(links.filter(r => !r.completed_at),lessonPair),
    pendingVersionAttemptPairs: count(attempts.filter(r => r.status === 'pending'),attemptPair),
    recentVersionAttemptPairs: count(recent,attemptPair),
    sharedVersions: shared.size,
    restoredOnlyBindings: other ? differences(other,current) : null,
    currentOnlyBindings: other ? differences(current,other) : null,
    incompleteExportRecords: exports?.filter(r => !headerEvidence(r) || !r.voices.every(voiceEvidence)).length ?? null,
    incompleteExportHeaders: exports?.filter(r => !headerEvidence(r)).length ?? null,
    incompleteArchiveRows: copies?.filter(({voice}) => !voiceEvidence(voice)).length ?? null,
    observedArchiveVersions: archiveRows ? count(archiveRows,r => archive(r.voice)) : null,
    observedExportLinks: exportLinks ? count(exportLinks,({voice,receipt:{identity:id}}) =>
      JSON.stringify([archive(voice),id.environment,id.deploymentId,id.backupId,id.snapshotSha256])) : null,
    exportRowsMissingEvidence: copies && comparable ? copies.length - comparable.length : null,
    exportRowsWithoutMatchingReceipt: comparable?.filter(({voice}) => !recorded.has(evidence(voice))).length ?? null,
    exportRowsWithMatchingReceipt: comparable?.filter(({voice}) => recorded.has(evidence(voice))).length ?? null,
    incompletePriorWrites: previousWrites?.filter(r => !originalEvidence(r)).length ?? null,
    unconfirmedWrites: previousWrites?.filter(r => r.state === 'unconfirmed').length ?? null,
    priorWritesWithoutVersion: previousWrites?.filter(r => !hasVersion(r)).length ?? null,
    priorWritesWithoutLessonLink: comparableWrites?.filter(r => !linked.has(evidence(r))).length ?? null,
    priorWritesReportedAbsent: previousWrites?.filter(r => r.observation === 'absent').length ?? null,
    priorWritesWithoutMatchingReceipt: comparableWrites?.filter(r => !recorded.has(evidence(r))).length ?? null,
    preparedVersionLinks: distinctWork(prepared),
    writingVersionLinks: distinctWork(writing),
    incompletePreparedRows: unknownWork(prepared),
    incompleteWritingRows: unknownWork(writing),
  };
}
