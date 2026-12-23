import { restoreListeningInputs } from './restore-listening-inputs.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildRestoreSql, columnsForSnapshotTable, restoreTargetTable, snapshotCell, snapshotRowsForTarget, trustedAudioHistorySnapshot } from '../lib/backup-contract.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, list) => {
  if (value.startsWith('--')) pairs.push([value.slice(2), list[index + 1]]);
  return pairs;
}, []));
if (!args.file) throw new Error('Usage: node scripts/restore-drill.mjs --file /path/to/private-backup.json');

const snapshot = JSON.parse(readFileSync(resolve(args.file), 'utf8'));
const legacyOwnerId = args['legacy-owner'] || 'restore-drill-legacy-owner';
const sqlite = new DatabaseSync(':memory:');
try {
  for (const migration of readdirSync('drizzle').filter((name) => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(resolve('drizzle', migration), 'utf8'));
  }
  const inputs=restoreListeningInputs(args);
  sqlite.exec(buildRestoreSql(snapshot,{legacyOwnerId,...inputs}));
  const expectedSnapshot=trustedAudioHistorySnapshot(snapshot,inputs);

  const tables = [];
  for (const [sourceTable, expected] of Object.entries(expectedSnapshot.tables)) {
    const table = restoreTargetTable(snapshot, sourceTable);
    const columns = columnsForSnapshotTable(snapshot, sourceTable);
    if (!columns || !Array.isArray(expected)) throw new Error(`Invalid backup table: ${table}`);
    // Owner stops are restored by policy, not copied; checked after this loop.
    if (table.startsWith('reviewed_public_source_')) continue;
    const exists = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    if (!exists && expected.length === 0) {
      tables.push({ table, rows: 0 });
      continue;
    }
    const actual = sqlite.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
    const sourceRows = snapshotRowsForTarget(expectedSnapshot, table) ?? expected;
    const canonical = (row) => JSON.stringify(columns.map((column) => snapshotCell(table, row, column, legacyOwnerId) ?? null));
    const expectedRows = sourceRows.map(canonical).sort();
    let comparable = actual;
    if(table==='backup_events'){
      // The first generated statement records this recovery. Require exactly
      // one new, canonical marker, while comparing every prior event verbatim.
      const priorIds=new Set(sourceRows.map(row=>row.id));
      const extra=actual.filter(row=>!priorIds.has(row.id));
      const fence=extra[0];
      if(extra.length!==1||fence.created_by!=='system:fresh-goal-restore-fence'||
         !/^fresh-goal-restore:[a-f0-9]{32}$/.test(fence.id)||
         !Number.isFinite(Date.parse(fence.created_at))||new Date(fence.created_at).toISOString()!==fence.created_at)
        throw new Error('Restore verification failed for new Goal audio recovery fence.');
      comparable=actual.filter(row=>row.id!==fence.id);
    }
    const actualRows = comparable.map(canonical).sort();
    if (JSON.stringify(expectedRows) !== JSON.stringify(actualRows)) {
      throw new Error(`Restore verification failed for ${table} (expected ${expected.length}; restored ${actual.length}).`);
    }
    tables.push({ table, rows: actual.length });
  }
  // Fail closed: every profile stop is restored, or all reviewed public references are paused; no approval moves here.
  const paused = Boolean(sqlite.prepare('SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1').get());
  const stops = (snapshot.tables.reviewed_public_source_grants ?? []).filter((row) => row.approved === 0);
  const kept = stops.filter((row) => sqlite.prepare('SELECT 1 FROM reviewed_public_source_grants WHERE learner_id=? AND approved=0').get(row.learner_id));
  const mustPause = snapshot.format === 4 && (snapshot.tables.reviewed_public_source_control === undefined ||
    snapshot.tables.reviewed_public_source_control.some((row) => row.paused === 1) || kept.length < stops.length);
  if ((mustPause && !paused) || sqlite.prepare('SELECT 1 FROM reviewed_public_source_grants WHERE approved=1').get()) {
    throw new Error('Restore verification failed for reviewed public source stops.');
  }
  tables.push({ table: 'reviewed_public_source_grants', rows: kept.length, stops: stops.length }, { table: 'reviewed_public_source_control', paused });
  console.log(JSON.stringify({ result: 'restore verified in a fresh in-memory SQLite database', tables }, null, 2));
} finally {
  sqlite.close();
}
