export const lessonSolModel = 'gpt-6.2-sol';
type Rates = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

function configuredRates(table: string, model: string): Rates | undefined {
  try {
    return JSON.parse(table)?.[model];
  } catch {
    return undefined;
  }
}

// Standard USD per million tokens, including default 30-minute cache writes.
// https://developers.openai.com/api/docs/models/gpt-6.2-sol (11 December 2026).
export function solStandardRates(table: string | undefined) {
  if (table === undefined) return { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 };
  const rates = configuredRates(table, lessonSolModel);
  if (!rates) return null;
  const { input, output, cacheRead, cacheWrite } = rates;
  if (cacheRead === undefined || cacheWrite === undefined ||
      ![input, output, cacheRead, cacheWrite].every(rate => Number.isFinite(rate) && rate > 0)) return null;
  return { input, output, cacheRead, cacheWrite };
}

export function estimateCost(
  usage: { model: string; inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number },
  table: string | undefined,
  providerCalls?: number,
): number | null {
  if (usage.model === 'none') return 0;
  if (usage.model === lessonSolModel) {
    const rates = solStandardRates(table);
    const reads = usage.cachedInputTokens;
    const writes = usage.cacheWriteTokens;
    // The result contains one provider receipt. A repair can incur another charge.
    if (!rates || (providerCalls !== undefined && providerCalls !== 1) || reads === undefined || writes === undefined ||
        ![usage.inputTokens, usage.outputTokens, reads, writes].every(n => Number.isSafeInteger(n) && n >= 0) ||
        reads + writes > usage.inputTokens) return null;
    const ordinary = usage.inputTokens - reads - writes;
    const inputCost = ordinary * rates.input + reads * rates.cacheRead + writes * rates.cacheWrite;
    const longContext = usage.inputTokens > 272_000;
    return (inputCost * (longContext ? 2 : 1) + usage.outputTokens * rates.output * (longContext ? 1.5 : 1)) / 1e6;
  }
  if (!table) return null;
  const rate = configuredRates(table, usage.model);
  if (!rate || !Number.isFinite(rate.input) || !Number.isFinite(rate.output) || rate.input < 0 || rate.output < 0) return null;
  return (
    ((usage.inputTokens - Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0)) * rate.input +
      Math.min(usage.inputTokens, usage.cachedInputTokens ?? 0) * (rate.cacheRead ?? rate.input) +
      usage.outputTokens * rate.output +
      (usage.cacheReadTokens ?? 0) * (rate.cacheRead ?? rate.input) +
      (usage.cacheWriteTokens ?? 0) * (rate.cacheWrite ?? rate.input)) /
    1e6
  );
}
