import assert from 'node:assert/strict';
import test from 'node:test';
import { openAiEngine } from '../lib/ai/openai.mjs';

const input = {
  system: 'Return a synthetic grade.',
  user: 'Demo answer.',
  schema: { type: 'object', properties: { score: { type: 'number' }, comment: { type: 'string' } }, required: ['score'] },
};

test('OpenAI uses Responses, a strict schema, and the intended model and 90s timeout for each default job', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  for (const [kind, purpose, model, effort, diagnosisOnly = false] of [
    ['assess', 'submission', 'gpt-6.2-sol', 'medium'],
    ['assess', 'submission', 'gpt-6-luna', 'none', true],
    ['assess', 'recheck', 'gpt-6.1-terra', 'low'],
    ...['initial', 'daily', 'request'].map(purpose => ['plan', purpose, 'gpt-6.2-sol', 'medium']),
  ]) {
    const engine = openAiEngine({ apiKey: 'test-key', kind, purpose, fetcher: async (url, request) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const body = JSON.parse(request.body);
      assert.equal(body.model, model);
      assert.deepEqual(body.reasoning, { effort });
      assert.equal(body.service_tier, 'default');
      assert.equal(body.store, false);
      if (kind === 'plan') {
        assert.equal(body.text.format.type, 'json_object');
        assert.match(body.input, /"required":\["score"\]/);
        assert.ok(body.input.indexOf('schema') < body.input.indexOf(input.user));
      } else {
        assert.equal(body.text.format.strict, true);
        assert.deepEqual(body.text.format.schema.required, ['score', 'comment']);
      }
      assert.equal(request.redirect, 'manual');
      return Response.json({
        status: 'completed', model,
        output: [
          { type: 'reasoning' },
          { type: 'message', content: [{ type: 'output_text', text: '{"score":1,"comment":null}' }] },
        ],
        usage: { input_tokens: 31, output_tokens: 20, input_tokens_details: { cached_tokens: 12, cache_write_tokens: 2 } },
      });
    } });
    const result = await engine.run({ ...input, diagnosisOnly });
    assert.deepEqual(result.json, { score: 1 });
    assert.equal(result.usage.inputTokens, 31);
    assert.equal(result.usage.outputTokens, 20);
    assert.equal(result.usage.cachedInputTokens, 12);
  }
  assert.deepEqual(timeout.mock.calls.map(call=>call.arguments[0]), Array(6).fill(90_000));
});

test('OpenAI rejects images before fetch and treats exhausted credit as non-retryable', async () => {
  let calls = 0;
  const engine = openAiEngine({ apiKey: 'test-key', kind: 'assess', fetcher: async () => {
    calls++;
    return Response.json({ error: { code: 'credit_balance_exhausted', message: 'private value' } }, { status: 429 });
  } });
  await assert.rejects(engine.run({ ...input, images: [{}] }), /only supports text/);
  assert.equal(calls, 0);
  await assert.rejects(engine.run(input), error => error.retryable === false && !error.message.includes('private value'));
});

test('OpenAI text-only runner returns a sensitive job before calling the model', async () => {
  const { processJob } = await import('../lib/ai/job.mjs');
  let returned = false;
  const hub = {
    context: async () => ({ learner: {}, subject: { sensitivity: 'child_dev' } }),
    fail: async (_, __, retryable) => { returned = retryable; },
  };
  const output = await processJob(hub, { jobId: 'demo', kind: 'assess' }, {
    name: 'openai',
    run: async () => assert.fail('Sensitive text may not reach this runner'),
  });
  assert.equal(output.status, 'returned');
  assert.equal(returned, true);
});


test('OpenAI refuses redirects without forwarding credentials', async () => {
  let requests = 0;
  const engine = openAiEngine({ apiKey: 'test-key', kind: 'assess', fetcher: async (_, request) => {
    requests++;
    assert.equal(request.redirect, 'manual');
    return new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } });
  } });
  await assert.rejects(engine.run(input), /OpenAI HTTP 302/);
  assert.equal(requests, 1);
});


test('Queue still blocks photos of sensitive notebooks before calling the model', async () => {
  const { processJob } = await import('../lib/ai/job.mjs');
  for (const [kind, context] of [
    ['assess', { learner: {}, subject: { sensitivity: 'child_dev' }, attempts: [{ attachments: [{}] }] }],
    ['assess', { learner: { role: 'adult' }, subject: { sensitivity: 'clinical' }, attempts: [{ attachments: [{}] }] }],
  ]) {
    let failures = 0;
    const result = await processJob({
      context: async () => context,
      fail: async (_lease, _reason, retryable) => { failures++; assert.equal(retryable, true); },
      attachment: async () => assert.fail('Blocked jobs must not read attachments'),
    }, { jobId: 'blocked', kind }, {
      name: 'openai', queueVision: true, vision: true,
      run: async () => assert.fail('Blocked jobs must not call the model'),
    });
    assert.equal(result.status, 'returned');
    assert.equal(failures, 1);
  }
});

test('Queue serves child profiles and sensitive text notebooks (decision 11.3), scrubbing the display name', async () => {
  const { processJob } = await import('../lib/ai/job.mjs');
  for (const [kind, context] of [
    ['plan', { learner: { role: 'child', displayName: 'Ếch', ref: 'lrn_x' }, subjects: [{ sensitivity: 'normal', title: 'Ếch học toán' }] }],
    ['plan', { learner: { role: 'adult', displayName: 'Vu', ref: 'lrn_y' }, subjects: [{ sensitivity: 'clinical' }] }],
    ['assess', { learner: { role: 'adult', displayName: 'Vu', ref: 'lrn_y' }, subject: { sensitivity: 'child_dev' }, attempts: [] }],
  ]) {
    const reasons = [];
    await processJob({
      context: async () => context,
      fail: async (_lease, reason) => { reasons.push(reason); return {}; },
      heartbeat: async () => ({}),
    }, { jobId: 'open', kind }, {
      name: 'openai', queueVision: true, vision: true,
      run: async input => { assert.ok(!JSON.stringify(input).includes('Ếch')); throw Object.assign(new Error('stop'), { retryable: false }); },
    }).catch(() => {});
    assert.ok(!reasons.some(reason => /Đợt thử OpenAI/.test(String(reason))), kind + ' must pass the profile and sensitivity gate');
  }
});

test('incomplete response preserves its safe status and token-limit reason',async()=>{
 const engine=openAiEngine({apiKey:'fake',kind:'assess',purpose:'submission',fetcher:async()=>Response.json({model:'gpt-6.2-sol',status:'incomplete',incomplete_details:{reason:'max_output_tokens'},usage:{input_tokens:12,output_tokens:6000,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}}})});
 await assert.rejects(engine.run(input),error=>error.invalidCode==='response_status_incomplete_max_output_tokens' && error.usage.outputTokens===6000);
});

test('cached input is optional and is priced as part of input, not in addition', async () => {
  const { estimateCost } = await import('../lib/ai-jobs/cost.ts');
  const prices = JSON.stringify({ demo: { input: 2, output: 4, cacheRead: 0.5 } });
  assert.equal(estimateCost({ model: 'demo', inputTokens: 100, outputTokens: 10, cachedInputTokens: 40 }, prices), 0.00018);
  assert.equal(estimateCost({ model: 'demo', inputTokens: 100, outputTokens: 10 }, prices), 0.00024);
});

test('Sol refuses unpriced configuration before reservation and requires a matching metered receipt', async () => {
  const { solReceipt } = await import('./fixtures/sol-receipt.mjs');
  for (const priceTable of ['{}', 'null', 'invalid', '{"gpt-6.2-sol":{"input":2,"output":10}}']) {
    const engine = openAiEngine({ apiKey: 'fixture', kind: 'assess', priceTable,
      beforeFetch: () => assert.fail('Unexpected reservation'), fetcher: () => assert.fail('Unexpected request') });
    await assert.rejects(engine.run(input), /price table/);
  }
  for (const change of [{ model: 'gpt-6-luna' }, { model: undefined }, { service_tier: 'priority' },
    { usage: undefined }, { usage: { input_tokens: 10, output_tokens: 4 } },
    { usage: { ...solReceipt.usage, input_tokens_details: { cached_tokens: 9, cache_write_tokens: 2 } } },
    { usage: { ...solReceipt.usage, output_tokens: 0 } }]) {
    const engine = openAiEngine({ apiKey: 'fixture', kind: 'assess', fetcher: async () => Response.json({ ...solReceipt, ...change }) });
    await assert.rejects(engine.run(input), /not confirmed/);
  }
});

test('Sol estimates one metered Standard response with cache reads, writes and long-context pricing', async () => {
  const { estimateCost } = await import('../lib/ai-jobs/cost.ts');
  const usage = { model: 'gpt-6.2-sol', inputTokens: 100, cachedInputTokens: 30, cacheWriteTokens: 20, outputTokens: 10 };
  assert.equal(estimateCost(usage, undefined, 1), 253 / 1e6);
  assert.equal(estimateCost({ ...usage, inputTokens: 272001 }, undefined, 1), ((271951 * 2 + 3 + 50) * 2 + 150) / 1e6);
  assert.equal(estimateCost(usage, undefined, 2), null);
  assert.equal(estimateCost({ ...usage, cacheWriteTokens: undefined }, undefined, 1), null);
});
