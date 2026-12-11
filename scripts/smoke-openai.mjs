import { openAiEngine } from '../lib/ai/openai.mjs';
import { estimateCost } from '../lib/ai-jobs/cost.ts';

const cases = [
  {
    kind: 'assess', purpose: 'submission',
    task: 'German learner writes "Ich kann morgen kommen" to confirm availability. Give one point for communicating that they can come tomorrow and one for correct modal verb order. Return the total score out of two and one short feedback sentence in German.',
    schema: { score: { type: 'integer' }, feedback: { type: 'string' } },
    accepts: result => result.score === 2 && typeof result.feedback === 'string' && result.feedback.trim().length > 0,
  },
  {
    kind: 'plan', purpose: 'request',
    task: 'Draft one short German A2 writing exercise to practise arranging a meeting. Return a German task prompt and exactly two short assessment criteria in German.',
    schema: { prompt: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } } },
    accepts: result => typeof result.prompt === 'string' && result.prompt.trim().length > 0 &&
      Array.isArray(result.criteria) && result.criteria.length === 2 && result.criteria.every(c => typeof c === 'string' && c.trim()),
  },
];

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey?.trim()) {
  console.error('Cần OPENAI_API_KEY của project staging.');
  process.exitCode = 1;
} else {
  for (const { kind, purpose, task, schema, accepts } of cases) {
    try {
      const engine = openAiEngine({ apiKey, kind, purpose, priceTable: process.env.AI_PRICE_TABLE });
      const { json, usage } = await engine.run({
        system: 'Use only the supplied synthetic task. Return a JSON object.',
        user: task,
        schema: { type: 'object', properties: schema, required: Object.keys(schema) },
      });
      const estimatedUsd = estimateCost(usage, process.env.AI_PRICE_TABLE, 1);
      if (!accepts(json) || estimatedUsd === null) throw new Error('Unconfirmed synthetic result or usage.');
      console.log(JSON.stringify({ kind, ...usage, estimatedUsd }));
    } catch (error) {
      console.error(kind + ': ' + error.message);
      process.exitCode = 1;
      break;
    }
  }
}
