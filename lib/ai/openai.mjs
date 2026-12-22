import { strictSchema, stripOptionalNulls } from './schema.mjs';
import { lessonSolModel, solStandardRates } from '../ai-jobs/cost.ts';

export const OPENAI_MODELS = Object.freeze({
  assess: lessonSolModel,
  plan: lessonSolModel,
  diagnosis: 'gpt-6-luna',
  recheck: 'gpt-6.1-terra',
});

// OpenAI's structured output subset has no prefixItems. The Hub still checks
// ordering, item IDs and positional content against the original validator.
function responsesSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(responsesSchema);
  const { prefixItems, items, ...rest } = schema;
  const result = Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, responsesSchema(value)]));
  if (prefixItems?.length) result.items = { anyOf: prefixItems.map(responsesSchema) };
  else if (items && typeof items === 'object') result.items = responsesSchema(items);
  else if (result.type === 'array') result.items = { type: 'null' };
  return result;
}

export function openAiEngine({ apiKey, kind, purpose, fetcher = fetch, beforeFetch = /** @type {(lane: string) => Promise<void>} */ (async () => {}), allowVision = false, priceTable = /** @type {string | undefined} */ (undefined),
  requestWindow = /** @type {undefined | { remainingMs: () => number, timing: (stage: string, ms: number) => void }} */ (undefined),
}) {
  if (kind !== 'assess' && kind !== 'plan') throw new Error('Unsupported OpenAI job kind.');
  if (!apiKey?.trim()) throw new Error('Missing OpenAI project API key.');

  return {
    name: 'openai',
    queueVision: allowVision,
    privateNames: /** @type {string[]} */ ([]),
    vision: allowVision && kind === 'assess',
    async run({ system, user, schema, images = [], preserveRawAudio = false, diagnosisOnly = false, modelOverride = undefined }) {
      const lane = purpose === 'recheck' ? 'recheck' : kind === 'assess' && diagnosisOnly ? 'diagnosis' : kind;
      const model = modelOverride ?? OPENAI_MODELS[lane];
      if (model === lessonSolModel && !solStandardRates(priceTable)) throw new Error('OpenAI lesson price table is invalid.');
      if (images.length && (!allowVision || kind !== 'assess')) throw new Error('OpenAI pilot only supports text.');
      const started = Date.now();
      let requestSchema;
      try {
        if (kind !== 'plan') requestSchema = responsesSchema(strictSchema(schema));
      } catch {
        throw new Error('OpenAI schema preparation failed.');
      }
      const requestBody = () => JSON.stringify({
        model,
        instructions: system,
        input: images.length ? [{ role: 'user', content: [{ type: 'input_text', text: user }, ...images.map(img => ({ type: 'input_image', image_url: 'data:' + img.mime + ';base64,' + img.base64 }))] }] : kind === 'plan' ? 'Return one JSON object. Follow this schema and omit unused optional fields:\n' + JSON.stringify(schema) + '\n' + user : user,
        store: false,
        service_tier: 'default',
        reasoning: { effort: model === lessonSolModel ? 'medium' : lane === 'recheck' ? 'low' : 'none' },
        // A formatted 14-item plan with detailed rubrics measured ~13k o200k_base tokens offline.
        // The plan cap also covers reasoning. Assessment keeps its separate budget.
        max_output_tokens: kind === 'plan' ? 16_000 : 6000,
        text: { format: kind === 'plan' ? { type: 'json_object' }
          : { name: 'learning_hub_result', type: 'json_schema', strict: true, schema: requestSchema } },
      });
      // Prepare the longer request before reserving its only call.
      const preparedBody = requestWindow ? requestBody() : undefined;
      await beforeFetch(lane);
      const requestPayload = preparedBody ?? requestBody();
      const timeoutMs = requestWindow ? requestWindow.remainingMs() : 90_000;
      const signal = AbortSignal.timeout(timeoutMs);
      const fetchStarted = Date.now();
      const isTimeout = error => error?.name === 'TimeoutError' || error?.name === 'AbortError' ||
        (requestWindow && (signal.aborted || Date.now() - fetchStarted >= timeoutMs));
      let response;
      try {
        response = await fetcher('https://api.openai.com/v1/responses', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: requestPayload,
          signal,
          redirect: 'manual',
        });
      } catch (error) {
        // Only a rejected fetch can qualify for owner recovery. A cancellation
        // unrelated to our deadline is an uncertain transport result.
        if ((error?.name === 'TimeoutError' || error?.name === 'AbortError') &&
            (!requestWindow || signal.aborted))
          throw new Error('OpenAI request timed out.');
        throw new Error('OpenAI request transport failed.');
      } finally {
        requestWindow?.timing('headers', Date.now() - fetchStarted);
      }

      // Even at the deadline, received headers are evidence of a response.
      if (requestWindow && isTimeout()) {
        void response.body?.cancel().catch(() => {});
        throw new Error('OpenAI response headers arrived late.');
      }
      const bodyStarted = Date.now();
      let body = null;
      try {
        // Some response streams do not propagate fetch cancellation to a
        // pending read. Bound the wait with the original signal, never reset it.
        if (requestWindow) {
          let rejectBody;
          const expired = new Promise((_, reject) => { rejectBody = () => reject(signal.reason); });
          signal.addEventListener('abort', rejectBody, { once: true });
          try {
            if (signal.aborted) throw signal.reason;
            body = await Promise.race([response.json(), expired]);
          } finally {
            signal.removeEventListener('abort', rejectBody);
          }
        } else body = await response.json();
        if (requestWindow && isTimeout()) throw signal.reason;
      } catch (error) {
        if (requestWindow && isTimeout(error))
          throw new Error('OpenAI response body timed out.');
        if (requestWindow && response.ok && !(error instanceof SyntaxError))
          throw new Error('OpenAI response body transport failed.');
      } finally {
        requestWindow?.timing('body', Date.now() - bodyStarted);
      }
      if (!response.ok) {
        const code = body?.error?.code;
        const knownCode = ['credit_balance_exhausted', 'project_spend_limit_exceeded', 'organization_spend_limit_exceeded', 'rate_limit_exceeded',
          'invalid_json_schema', 'invalid_api_key', 'model_not_found', 'insufficient_permissions', 'unsupported_value', 'invalid_request_error'].includes(code);
        const error = new Error('OpenAI HTTP ' + response.status + (knownCode ? ' (' + code + ')' : ''));
        error.retryable = response.status >= 500 || (response.status === 429 && code === 'rate_limit_exceeded');
        throw error;
      }
      const usage = body?.usage;
      const details = usage?.input_tokens_details;
      const cached = details?.cached_tokens;
      const writes = details?.cache_write_tokens;
      const count = value => Number.isSafeInteger(value) && value >= 0;
      if (model === lessonSolModel && (
        body?.model !== model || !count(usage?.input_tokens) || usage.input_tokens === 0 ||
        !count(usage.output_tokens) || !count(cached) || !count(writes) || cached + writes > usage.input_tokens ||
        (details.cache_write_tokens_details?.ttl_12h_tokens ?? 0) !== 0 ||
        (body.service_tier != null && body.service_tier !== 'default')
      )) throw new Error('OpenAI lesson model, tier or token usage was not confirmed.');
      const responseUsage = {
        model: body?.model || model,
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        ...(count(cached) && cached <= usage.input_tokens && { cachedInputTokens: cached }),
        ...(model === lessonSolModel && { cacheWriteTokens: writes }),
        ms: Date.now() - started,
      };
      const invalidResponse = (message, code) => {
        const error = new Error(message);
        if (usage) { error.invalidOutput = true; error.invalidCode = code; error.usage = responseUsage; }
        return error;
      };
      if (body?.status !== 'completed') {
        const status = ['failed', 'incomplete', 'cancelled', 'queued', 'in_progress'].includes(body?.status) ? body.status : 'unknown';
        const reason = ['max_output_tokens', 'content_filter'].includes(body?.incomplete_details?.reason) ? body.incomplete_details.reason : null;
        throw invalidResponse('OpenAI response status: ' + status + (reason ? ' (' + reason + ')' : ''), 'response_status_' + status + (reason ? '_' + reason : ''));
      }
      if (model === lessonSolModel && usage.output_tokens === 0)
        throw new Error('OpenAI lesson output token usage was not confirmed.');
      const content = (body.output ?? []).filter(item => item.type === 'message').flatMap(item => item.content ?? []);
      if (content.some(item => item.type === 'refusal')) throw invalidResponse('OpenAI declined this response.', 'response_refused');
      const output = content.filter(item => item.type === 'output_text').map(item => item.text).join('');
      let json;
      try {
        json = JSON.parse(output);
      } catch {
        const error = new Error('OpenAI response was not valid JSON.');
        error.invalidOutput = true;
        error.invalidCode = 'invalid_json';
        error.usage = usage ? responseUsage : null;
        throw error;
      }

      let clean;
      try { clean = stripOptionalNulls(schema, json, kind === 'plan' && preserveRawAudio); }
      catch { throw invalidResponse('OpenAI response normalization failed.', 'response_normalization'); }
      return { json: clean, usage: responseUsage };
    },
  };
}
