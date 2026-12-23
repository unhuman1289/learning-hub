import {sha256Hex} from './hash.ts';
import {canonical} from './ai-jobs/context/common.ts';
import {withoutLocalFractionConsent} from './lesson-v2/local-fraction-consent-key.mjs';
import { backupColumns, nonRestorableProfileTables } from './backup-contract.mjs';
import { captureListeningExport, prepareScopedLongArchives, extendedListeningPairs, type ListeningCustodyBucket } from './audio/listening-export-custody.ts';

type Statement = {
  bind(...values: unknown[]): Statement;
  run(): Promise<unknown>;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
};
/** The D1 surface the backup needs; tests pass an in-memory adapter. */
type BackupDb = { prepare(sql: string): Statement; batch(statements: Statement[]): Promise<unknown[]> };

export type LearningBackup = {
  format: 4;
  deploymentId: string;
  exportedAt: string;
  backupId: string;
  downloadScope?: 'redacted-ui-download';
  tables: Record<string, Record<string, unknown>[]>;
};

const tableNames = Object.keys(backupColumns);
const backupPrefix = (environment: string) => `learning-hub/${environment}/backups/`;
/** Old downloaders list only backups/. Full protected objects never enter it. */
const recoveryPrefix = (environment:string) => `learning-hub/${environment}/protected-profile-recovery/`;
export const backupUiProjection='canonical-redaction-v2';
function removeLocalConsent(rows:Record<string,unknown>[]|undefined) {
  return rows?.map(row=>Object.hasOwn(row,'preferences')
    ? {...row,preferences:withoutLocalFractionConsent(row.preferences)} : row);
}
function withoutLocalConsent(tables:LearningBackup['tables']) {
  const cleaned=removeLocalConsent(tables.learner_settings);
  return cleaned ? {...tables,learner_settings:cleaned} : tables;
}
const privateSubjectColumns=new Set(['profile_text','profile_private_layout','profile_auto_assessment','profile_review_week']);

export function backupForUiDownload(snapshot:LearningBackup):LearningBackup {
  let redacted=snapshot.downloadScope==='redacted-ui-download' ||
    !!snapshot.tables.listening_original_voices?.length || !!snapshot.tables.scoped_audio_versions?.length ||
    !!snapshot.tables.scoped_audio_write_claims?.length || !!snapshot.tables.scoped_long_audio_custody?.length || !!snapshot.tables.scoped_audio_retirements?.length || extendedListeningPairs(snapshot).length > 0;
  const subjects=(snapshot.tables.subjects??[]).map(row=>Object.fromEntries(Object.entries(row)
    .filter(([key,value])=>{
      if(!privateSubjectColumns.has(key))return true;
      if(value!=null && (key!=='profile_private_layout'||Number(value)!==0))redacted=true;
      return false;
    })));
  return {...snapshot,tables:{...withoutLocalConsent(snapshot.tables),subjects,listening_original_voices:[],scoped_audio_versions:[],scoped_audio_write_claims:[],scoped_long_audio_custody:[],scoped_audio_retirements:[]},
    ...(redacted&&{downloadScope:'redacted-ui-download' as const})};
}


async function snapshotQueries(db: BackupDb) {
  // Old backup formats retain empty entries after a legacy table is retired.
  const catalog = await db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all<{ name: string }>();
  const present = new Set((catalog.results ?? []).map(row => row.name));
  const retired = new Set([
    'listening_original_voices','scoped_audio_versions','scoped_audio_write_claims','scoped_long_audio_custody','scoped_audio_retirements',
    'audio_asset_digests', 'lesson_engine_seals', 'lesson_error_revisits', 'study_batches', 'reviewed_public_source_grants', 'reviewed_public_source_control', 'public_reference_editions', 'knowledge_weekly_runs', 'notebook_public_source_pools', 'notebook_public_source_rotations', 'public_rotation_lookup_runs', 'goal_assignments', 'notebook_reference_exercise_provenance', 'language_journeys', 'language_journey_steps', 'speaking_history', 'daily_manual_requests', 'language_assignments', 'daily_cron_runs', 'assessment_work', 'assessment_admission', 'submission_skill_work', 'submission_skill_scan', 'assessment_rollback_fence', // Additive tables may be absent on the previous schema.
    'learning_workspace', 'learning_slots', 'learning_runs', 'runs', 'legacy_run_items',
    'automation_runs', 'run_targets', 'run_items', 'run_events',
    'mcp_event_subscriptions', 'mcp_event_deliveries',
  ]);
  // Approval generations are never restored; keep the metadata receipt as audit only.
  const projected = new Set(['learner_requests','public_rotation_lookup_runs']);
  return tableNames.map(table =>
    nonRestorableProfileTables.includes(table) || (!present.has(table) && retired.has(table))
      ? db.prepare('SELECT 1 WHERE 0')
      : db.prepare(`SELECT ${projected.has(table) ? backupColumns[table as keyof typeof backupColumns].join(',') : '*'} FROM ${table} ORDER BY rowid`),
  );
}

async function readConsistentSnapshot(
  db: BackupDb,
  deploymentId: string,
  now: Date,
  backupId = crypto.randomUUID(),
): Promise<LearningBackup> {
  const queries = await snapshotQueries(db);
  const results = await db.batch(
    queries,
  ) as { results?: Record<string, unknown>[] }[];

  if (results.length !== tableNames.length || tableNames.some((_, index) => !Array.isArray(results[index]?.results))) {
    throw new Error('Incomplete backup query results');
  }

  return {
    format: 4,
    deploymentId,
    exportedAt: now.toISOString(),
    backupId,
    tables: withoutLocalConsent(Object.fromEntries(tableNames.map((table, index) => [table, results[index].results!]))),
  };
}

/** Full internal snapshot; UI callers must use createUiBackup. */
export async function createBackup(
  db: BackupDb,
  userId: string,
  now = new Date(),
  deploymentId = 'learning-hub',
): Promise<LearningBackup> {
  const backupId = crypto.randomUUID();
  const createdAt = now.toISOString();
  const results = await db.batch([
    db.prepare('INSERT INTO backup_events(id,created_at,created_by) VALUES(?,?,?)').bind(backupId, createdAt, userId),
    ...await snapshotQueries(db),
  ]) as { results?: Record<string, unknown>[] }[];

  if (results.length !== tableNames.length + 1 || tableNames.some((_, index) => !Array.isArray(results[index + 1]?.results))) {
    throw new Error('Incomplete backup query results');
  }

  return {
    format: 4,
    deploymentId,
    exportedAt: createdAt,
    backupId,
    tables: withoutLocalConsent(Object.fromEntries(tableNames.map((table, index) => [table, results[index + 1].results!]))),
  };
}

export async function createUiBackup(db:BackupDb,userId:string,now=new Date(),deploymentId='learning-hub'){
  return backupForUiDownload(await createBackup(db,userId,now,deploymentId));
}

async function pruneBackups(bucket: R2Bucket, prefix: string, keep = 30): Promise<number> {
  const objects: { key: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    // Incomplete snapshots never displace a confirmed recovery generation.
    objects.push(...page.objects.filter(({key})=>!key.startsWith(prefix+'incomplete/')).map(({ key }) => ({ key })));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const obsolete = objects
    .sort((left, right) => right.key.localeCompare(left.key))
    .slice(keep)
    .map(({ key }) => key);
  if (obsolete.length) await bucket.delete(obsolete);
  return obsolete.length;
}

export async function getLatestStoredBackup(bucket: R2Bucket, environment: string) {
  const prefix = backupPrefix(environment);
  const objects: { key: string; uploaded?: Date }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    objects.push(...page.objects.map(({ key, uploaded }) => ({ key, uploaded })));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const latest = objects.sort((left, right) => right.key.localeCompare(left.key))[0];
  if (!latest) return null;
  const object = await bucket.get(latest.key);
  if (!object) return null;
  return { key: latest.key, uploadedAt: latest.uploaded?.toISOString() ?? null, object };
}

/** Write a verified D1 snapshot to R2, then record success in D1. */
export async function createStoredBackup(
  db: BackupDb,
  bucket: R2Bucket,
  options: {
    environment: string;
    createdBy: string;
    deploymentId?: string;
    now?: Date;
    backupId?: string;
    audioUploads?: ListeningCustodyBucket;
  },
) {
  const now = options.now ?? new Date();
  const backupId = options.backupId ?? crypto.randomUUID();
  const prefix = backupPrefix(options.environment);
  const filename=`${now.toISOString().replaceAll(':', '-')}-${backupId}.json`;
  const key=prefix+filename;
  let snapshot = await readConsistentSnapshot(db, options.deploymentId ?? 'learning-hub', now, backupId);
  let listening;
  try {
    if(await prepareScopedLongArchives(snapshot,options.environment,db,options.audioUploads,now))
      snapshot = await readConsistentSnapshot(db,options.deploymentId??'learning-hub',now,backupId);
    listening = await captureListeningExport(snapshot,options.environment,options.audioUploads);
  } catch (cause) {
    // An archive write can be unconfirmed after its irrevocable D1 claim.
    // Capture that claim in the incomplete recovery image too, rather than
    // exposing an older pre-claim snapshot as an available restore.
    snapshot=await readConsistentSnapshot(db,options.deploymentId??'learning-hub',now,backupId);
    // Preserve all D1 tables in the existing protected namespace. No UI copy,
    // successful event or retention pass until custody can be confirmed.
    const incompleteKey = recoveryPrefix(options.environment)+'incomplete/'+filename;
    const body = JSON.stringify({...snapshot,listeningCustodyStatus:'incomplete'});
    const written = await bucket.put(incompleteKey,body,{
      onlyIf:{etagDoesNotMatch:'*'},httpMetadata:{contentType:'application/json; charset=utf-8'},
      customMetadata:{environment:options.environment,backupId,listeningCustodyStatus:'incomplete'},
    });
    const copy = await bucket.get(incompleteKey);
    if (!copy?.version || copy.key !== incompleteKey || (written && written.version !== copy.version) ||
        copy.customMetadata?.listeningCustodyStatus !== 'incomplete' || await copy.text() !== body)
      throw new Error('Listening custody incomplete. Protected D1 snapshot unconfirmed.',{cause});
    throw new Error('Original extended Listening custody incomplete. Protected D1 snapshot saved without restore approval.',{cause});
  }
  const download=backupForUiDownload(snapshot);
  const protectedRecovery=download.downloadScope==='redacted-ui-download';
  const historyDigest=snapshot.tables.scoped_audio_retirements?.length?await sha256Hex(canonical(snapshot)):undefined;
  const putOptions={
    httpMetadata:{contentType:'application/json; charset=utf-8'},
    customMetadata:{environment:options.environment,backupId},
  };
  if(listening) {
    const originalKey = recoveryPrefix(options.environment)+filename.replace(/\.json$/, `-${listening.snapshotSha256}.json`);
    const original = JSON.stringify(snapshot);
    const metadata = {...putOptions.customMetadata,
      listeningCustodyKey:listening.receiptKey,listeningCustodyVersion:listening.receiptVersion,...(historyDigest?{audioHistorySnapshotSha256:historyDigest}:{})};
    const written = await bucket.put(originalKey,original,{
      ...putOptions,onlyIf:{etagDoesNotMatch:'*'},customMetadata:metadata,
    });
    const confirmed = await bucket.get(originalKey);
    if (!confirmed || confirmed.key !== originalKey || !confirmed.version ||
        (written && written.version !== confirmed.version) ||
        confirmed.customMetadata?.listeningCustodyKey !== metadata.listeningCustodyKey ||
        confirmed.customMetadata?.listeningCustodyVersion !== metadata.listeningCustodyVersion ||
        (historyDigest && confirmed.customMetadata?.audioHistorySnapshotSha256!==historyDigest)||
        await confirmed.text() !== original)
      throw new Error('Original extended Listening recovery backup is unconfirmed.');
  } else if(protectedRecovery&&historyDigest) {
    const originalKey=recoveryPrefix(options.environment)+filename.replace(/\.json$/,`-${historyDigest}.json`);
    const original=JSON.stringify(snapshot);
    const written=await bucket.put(originalKey,original,{...putOptions,onlyIf:{etagDoesNotMatch:'*'},
      customMetadata:{...putOptions.customMetadata,audioHistorySnapshotSha256:historyDigest}});
    const confirmed=await bucket.get(originalKey);
    if(!confirmed?.version||confirmed.key!==originalKey||(written&&written.version!==confirmed.version)||
        confirmed.customMetadata?.audioHistorySnapshotSha256!==historyDigest||await confirmed.text()!==original)
      throw Error('Audio history-only recovery snapshot unconfirmed');
  } else if (protectedRecovery) {
    await bucket.put(recoveryPrefix(options.environment)+filename,JSON.stringify(snapshot),putOptions);
  }
  await bucket.put(key,JSON.stringify(download),{...putOptions,customMetadata:{...putOptions.customMetadata,
    uiProjection:backupUiProjection,...(protectedRecovery?{downloadScope:'redacted-ui-download'}:{})}});
  await db.prepare('INSERT OR IGNORE INTO backup_events(id,created_at,created_by) VALUES(?,?,?)')
    .bind(backupId, snapshot.exportedAt, options.createdBy).run();

  let retentionWarning = false;
  try {
    await pruneBackups(bucket, prefix);
    if(protectedRecovery)await pruneBackups(bucket,recoveryPrefix(options.environment));
  } catch {
    retentionWarning = true;
  }

  return { backupId, createdAt: snapshot.exportedAt, key, retentionWarning };
}

export async function readBackupStatus(db: BackupDb, now = new Date()) {
  const row = await db.prepare("SELECT created_at FROM backup_events WHERE created_by NOT LIKE 'system:sites-import:%' AND created_by NOT IN ('system:fresh-goal-restore-fence','system:scoped-audio-retirement-checkpoint') ORDER BY created_at DESC LIMIT 1").first<{ created_at: string }>();
  return { lastCreatedAt: row?.created_at ?? null, due: !row || now.getTime() - Date.parse(row.created_at) > 7 * 86400000 };
}

// Read only object names. A later manual export must not hide a missed night.
export async function nightlyCustodyStatus(db: BackupDb, bucket: R2Bucket, environment: string) {
  const prefix = recoveryPrefix(environment) + 'incomplete/';
  let cursor: string | undefined;
  let lastIncompleteDay: string | null = null;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const {key} of page.objects) {
      const day = /-daily-(\d{4}-\d{2}-\d{2})\.json$/.exec(key)?.[1];
      if (day && (!lastIncompleteDay || day > lastIncompleteDay)) lastIncompleteDay = day;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const event = await db.prepare("SELECT id FROM backup_events WHERE created_by='system:scheduled' AND id GLOB 'daily-????-??-??' ORDER BY id DESC LIMIT 1").first<{id:string}>();
  const lastRecordedDay = event?.id.slice(6) ?? null;
  return { lastIncompleteDay, lastRecordedDay, unresolved: !!lastIncompleteDay && (!lastRecordedDay || lastIncompleteDay >= lastRecordedDay) };
}
