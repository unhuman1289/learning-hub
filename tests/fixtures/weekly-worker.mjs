import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';

/** Bundle the real Worker entry; the given weekly modules (and any `modules`,
 * keyed by the Worker's import specifier) are used as-is and every other
 * dependency is an inert stub, so only those steps run. */
export async function loadWorker(weekly, weeklySchedule, modules = {}, workerConsole = console) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const [bundle] = await build({
    root, configFile: false, envFile: false, logLevel: 'silent', server: { fs: { allow: [root] } },
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL('../../build/worker.ts', import.meta.url)), formats: ['cjs'] },
      rolldownOptions: { external: (id, importer) => Boolean(importer) && !id.endsWith('.md?raw') },
    },
  });
  const inert = new Proxy({}, { get: (_target, key) => key === '__esModule' ? false : () => Promise.resolve(undefined) });
  const workerModule = { exports: {} };
  runInNewContext(bundle.output.find(output => output.type === 'chunk').code, {
    module: workerModule, exports: workerModule.exports, console: workerConsole, Date,
    require: id => id === '../lib/knowledge/weekly' ? weekly : id === '../lib/knowledge/weekly-schedule.mjs' ? weeklySchedule : modules[id] ?? inert,
    fetch: () => assert.fail('Unexpected network request'),
  });
  return workerModule.exports.default ?? workerModule.exports;
}

/** One Worker cron tick, awaiting everything it scheduled. */
export async function tick(worker, db, stamp, cron = '*/5 * * * *', env = {}) {
  const pending = [];
  worker.scheduled({ cron, scheduledTime: Date.parse(stamp) }, { ...env, DB: db }, { waitUntil: promise => pending.push(promise) });
  await Promise.all(pending);
}
