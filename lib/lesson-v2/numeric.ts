// Model keys use a bare number or a fraction with a positive integer denominator.
// Units use key.unit. The decimal alternatives exclude ambiguous grouped forms like 1.000.
const keyMagnitude = String.raw`(?:[0-9]+(?:,[0-9]+)?|[0-9]{4,}\.[0-9]+|0{1,3}\.[0-9]{3}|[0-9]{1,3}\.(?:[0-9]{1,2}|[0-9]{4,}))`;
export const numericKeyValuePattern = `^[+-]?${keyMagnitude}(?:/0*[1-9][0-9]*)?$`;

export function normalizeNumericKeyValue(raw: string): string {
  return raw.trim().replace(/^x\s*=\s*/i, '').replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim();
}

const numericAnswerPattern = /^([+-]?\d+(?:[.,]\d+)?)(?:\s*\/\s*(\d+(?:[.,]\d+)?))?\s*([\p{L}\p{Sc}%°][^\d]{0,19})?$/u;

type Clarification = { clarification: string };

function numericParts(raw: string): { numerator: string; denominator?: string; unit: string } | Clarification | null {
  const match = raw.trim().replace(/\s+/g, ' ').match(numericAnswerPattern);
  if (!match) return null;
  const [, numerator, denominator, unit = ''] = match;
  for (const part of [numerator, denominator]) {
    const grouped = part?.match(/^([+-]?\d{1,3})\.(\d{3})$/);
    if (grouped && Number(grouped[1]) !== 0) {
      const thousands = Number(grouped[1] + grouped[2]);
      const decimal = String(Number(part)).replace('.', ',');
      return { clarification: `Bạn muốn viết ${thousands} hay ${decimal}?` };
    }
  }
  return { numerator, denominator, unit: unit.trim() };
}

export function readNumericAnswerV1(raw: string): { value: number; unit: string } | { clarification: string } | null {
  const parts = numericParts(raw);
  if (!parts || 'clarification' in parts) return parts;
  const toNumber = (part: string) => Number(part.replace(',', '.'));
  const numerator = toNumber(parts.numerator);
  const denominator = parts.denominator === undefined ? 1 : toNumber(parts.denominator);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return { value: numerator / denominator, unit: parts.unit };
}

export const readNumericAnswer = readNumericAnswerV1;

export function parseNumericAnswer(raw: string): { value: number; unit: string } | null {
  const parsed = readNumericAnswer(raw);
  return parsed && 'value' in parsed ? parsed : null;
}

// Limit each written component before allocating BigInts or cross-multiplying.
const maxExactDigits = 40;
function decimalRatio(value: string) {
  const [mantissa, exponent = '0'] = value.split('e');
  const [integral, fractional = ''] = mantissa.split(/[.,]/);
  const power = Number(exponent) - fractional.length;
  const digits = BigInt(integral + fractional);
  return power < 0
    ? { numerator: digits, denominator: BigInt(10) ** BigInt(-power) }
    : { numerator: digits * BigInt(10) ** BigInt(power), denominator: BigInt(1) };
}

export function readExactNumericAnswer(raw: string) {
  if (raw.length > 128) return null;
  const parts = numericParts(raw);
  if (!parts || 'clarification' in parts) return parts;
  if ([parts.numerator, parts.denominator].some(part => part && part.replace(/\D/g, '').length > maxExactDigits)) return null;
  const numerator = decimalRatio(parts.numerator);
  const denominator = decimalRatio(parts.denominator ?? '1');
  return denominator.numerator === BigInt(0) ? null : {
    numerator: numerator.numerator * denominator.denominator,
    denominator: numerator.denominator * denominator.numerator,
    unit: parts.unit,
  };
}

type NumericRatio = { numerator: bigint; denominator: bigint };
export function withinExactTolerance(actual: NumericRatio, expected: NumericRatio, tolerance: number) {
  const difference = actual.numerator * expected.denominator - expected.numerator * actual.denominator;
  const absolute = difference < BigInt(0) ? -difference : difference;
  if (tolerance === 0) return absolute === BigInt(0);
  const bound = decimalRatio(String(tolerance));
  return absolute * bound.denominator <= bound.numerator * actual.denominator * expected.denominator;
}
