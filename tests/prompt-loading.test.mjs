import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { systemPrompt } from '../lib/ai/job.mjs';

const markdown = name => readFileSync(new URL(`../integrations/runner-prompts/${name}.md`, import.meta.url), 'utf8');
const body = text => text.replace(/^[\s\S]*?\n---\n/, '').trim();

test('Worker sends raw markdown while the Node helper sends trimmed prompt bodies', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const [bundle] = await build({
    root,
    configFile: false,
    envFile: false,
    logLevel: 'silent',
    server: { fs: { allow: [root] } },
    build: {
      write: false,
      lib: { entry: fileURLToPath(new URL('../build/worker.ts', import.meta.url)), formats: ['cjs'] },
      rolldownOptions: { external: (id, importer) => Boolean(importer) && !id.endsWith('.md?raw') },
    },
  });
  const workerModule = { exports: {} };
  runInNewContext(bundle.output.find(output => output.type === 'chunk').code, {
    module: workerModule,
    exports: workerModule.exports,
    require: id => id === './openai-queue' ? { consumeOpenAi: (_batch, _env, getPrompt) => getPrompt } : {},
    fetch: () => assert.fail('Unexpected network request'),
  });
  const worker = workerModule.exports.default ?? workerModule.exports;
  const workerPrompt = worker.queue({ messages: [] }, {});

  const plan = markdown('plan-request');
  const assess = markdown('assess-openai');
  const recheck = markdown('assess-recheck');
  for (const [kind, purpose, raw, trimmed] of [
    ['plan', 'request', plan, body(plan)],
    ['assess', 'submission', assess, body(assess)],
    ['assess', 'recheck', `${assess}\n\n${recheck}`, `${body(assess)}\n\n${body(recheck)}`],
  ]) {
    assert.ok(workerPrompt(kind, purpose) === raw, `Worker ${kind}/${purpose} must preserve raw markdown`);
    assert.ok(systemPrompt(kind, purpose) === trimmed, `Node ${kind}/${purpose} must use trimmed prompt bodies`);
    assert.ok(raw !== trimmed, `${kind}/${purpose} must exercise the raw vs. trimmed difference`);
  }
});
