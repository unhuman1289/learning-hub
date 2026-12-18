import { canonical } from '../ai-jobs/context/common.ts';
import { audioSpec } from '../contracts/lesson-package-v3.ts';
import { sha256Hex } from '../hash.ts';
import { goalListenBank, type GoalListenBankEntry, type GoalListenBankId, type GoalListenLocale } from './goal-listen-bank.ts';
import { AUDIO_HASH, audioVariant } from './hash.mjs';
import { OPENAI_REALTIME_VOICE_PREFIX } from './openai-voices.ts';
import { MAX_PCM_WAV_BYTES, MAX_PCM_WAV_DURATION_MS, PCM_WAV_HEADER_BYTES, pcmWavDurationMs } from './wav.ts';

export const goalListenAssetVoices = Object.freeze({
  f: OPENAI_REALTIME_VOICE_PREFIX + 'marin',
  m: OPENAI_REALTIME_VOICE_PREFIX + 'cedar',
});
const maxManifestLength = 1024;
type Variant = 'f' | 'm';
type ByteDigests = Readonly<Record<Variant, string>>;
type Manifest = Readonly<{ version: 1; entries: ReadonlyMap<GoalListenBankId, ByteDigests> }>;

export type GoalListenAssetDb = {
  prepare(sql: string): {
    bind(...hashes: string[]): {
      all<T>(): Promise<{ results?: T[]; success?: boolean }>;
    };
  };
};

export type GoalListenAssetBindings = {
  // Trusted Worker config only. JSON: {"version":1,"entries":{"de-bakery-v1":{"f":"…","m":"…"}}}
  GOAL_LISTEN_AUDIO_MANIFEST?: string;
  UPLOADS?: Pick<R2Bucket, 'head' | 'get'>;
};

export type GoalListenAssetPin = Readonly<{
  id: GoalListenBankId;
  entrySha256: string;
  manifestVersion: 1;
  manifestSha256: string;
}>;

type AssetRow = Readonly<{
  hash: string;
  r2_key: string;
  lang: GoalListenLocale;
  rate: number;
  voices: string;
  bytes: number;
  duration_ms: number;
}>;

type VerifiedAsset = Readonly<{
  row: AssetRow;
  byteSha256: string;
  etag: string;
  version: string;
}>;

export type VerifiedGoalListenAssets = Readonly<{
  entry: GoalListenBankEntry;
  pin: GoalListenAssetPin;
  f: VerifiedAsset;
  m: VerifiedAsset;
  durationMs: number;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && AUDIO_HASH.test(value);
}

export function parseGoalListenManifest(raw: string | undefined): Manifest | null {
  if (typeof raw !== 'string' || raw.length > maxManifestLength) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || Object.keys(parsed).length !== 2 ||
      parsed.version !== 1 || !isRecord(parsed.entries)) return null;

  const entries = Object.entries(parsed.entries);
  if (!entries.length || entries.length > goalListenBank.length) return null;
  // Valid keys and values contain no colons. JSON.parse alone silently lets duplicate keys win.
  if (raw.split(':').length !== 3 + 3 * entries.length) return null;

  const digests = new Map<GoalListenBankId, ByteDigests>();
  for (const [id, value] of entries) {
    const entry = goalListenBank.find(item => item.id === id);
    if (!entry || !isRecord(value) || Object.keys(value).length !== 2 ||
        !isSha256(value.f) || !isSha256(value.m) || value.f === value.m) return null;
    digests.set(entry.id, { f: value.f, m: value.m });
  }
  return { version: 1, entries: digests };
}

async function makePin(entry: GoalListenBankEntry, manifest: Manifest): Promise<GoalListenAssetPin | null> {
  const entrySha256 = await sha256Hex(canonical(entry.audio));
  if (entrySha256 !== entry.sha256) return null;
  const manifestSha256 = await sha256Hex(canonical({
    version: manifest.version,
    entries: Object.fromEntries(manifest.entries),
  }));
  return Object.freeze({ id: entry.id, entrySha256, manifestVersion: manifest.version, manifestSha256 });
}

function matchingRow(row: AssetRow | undefined, entry: GoalListenBankEntry, expected: Awaited<ReturnType<typeof audioVariant>>): row is AssetRow {
  if (!row || row.hash !== expected.hash || row.r2_key !== 'audio/' + expected.hash + '.wav' ||
      row.lang !== entry.audio.lang || row.rate !== entry.audio.rate ||
      !Number.isSafeInteger(row.bytes) || row.bytes <= PCM_WAV_HEADER_BYTES || row.bytes > MAX_PCM_WAV_BYTES ||
      !Number.isSafeInteger(row.duration_ms) || row.duration_ms <= 0 || row.duration_ms > MAX_PCM_WAV_DURATION_MS) return false;
  try {
    const voices: unknown = JSON.parse(row.voices);
    return Array.isArray(voices) && voices.length === 2 &&
      voices[0] === expected.voices[0] && voices[1] === expected.voices[1];
  } catch {
    return false;
  }
}

async function readBounded(body: ReadableStream, length: number): Promise<ArrayBuffer | null> {
  const bytes = new Uint8Array(length);
  const reader = body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return offset === length ? bytes.buffer : null;
      if (chunk.value.byteLength > length - offset) {
        await reader.cancel();
        return null;
      }
      bytes.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function matchesObject(object: R2Object, row: AssetRow): boolean {
  return object.key === row.r2_key && object.size === row.bytes && object.httpMetadata?.contentType === 'audio/wav';
}

async function verifyAsset(bucket: NonNullable<GoalListenAssetBindings['UPLOADS']>, row: AssetRow, expectedSha256: string): Promise<VerifiedAsset | null> {
  const head = await bucket.head(row.r2_key);
  if (!head || !matchesObject(head, row) || !head.etag || !head.version) return null;
  const object = await bucket.get(row.r2_key, { onlyIf: { etagMatches: head.etag } });
  if (!object || !('body' in object)) return null;
  if (!matchesObject(object, row) || object.etag !== head.etag || object.version !== head.version) {
    await object.body.cancel();
    return null;
  }

  const bytes = await readBounded(object.body, row.bytes);
  if (!bytes || pcmWavDurationMs(bytes) !== row.duration_ms) return null;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== expectedSha256) return null;
  return Object.freeze({
    row: Object.freeze({ ...row }), byteSha256: expectedSha256, etag: object.etag, version: object.version,
  });
}

async function verifyPair(
  db: GoalListenAssetDb, bucket: NonNullable<GoalListenAssetBindings['UPLOADS']>,
  entry: GoalListenBankEntry, pin: GoalListenAssetPin, digests: ByteDigests,
): Promise<VerifiedGoalListenAssets | null> {
  const [expectedF, expectedM] = await Promise.all([
    audioVariant(entry.audio, goalListenAssetVoices, 'f'),
    audioVariant(entry.audio, goalListenAssetVoices, 'm'),
  ]);
  const { results = [], success } = await db.prepare(`SELECT hash, r2_key, lang, rate, voices, bytes, duration_ms
    FROM audio_assets WHERE hash IN (?, ?)`).bind(expectedF.hash, expectedM.hash).all<AssetRow>();
  if (success === false) throw new Error('Goal Listening audio asset read failed.');
  const rowF = results.find(row => row.hash === expectedF.hash);
  const rowM = results.find(row => row.hash === expectedM.hash);
  if (!matchingRow(rowF, entry, expectedF) || !matchingRow(rowM, entry, expectedM)) return null;
  const f = await verifyAsset(bucket, rowF, digests.f);
  if (!f) return null;
  const m = await verifyAsset(bucket, rowM, digests.m);
  if (!m) return null;
  return Object.freeze({ entry, pin, f, m, durationMs: Math.max(f.row.duration_ms, m.row.duration_ms) });
}

/** Pure config check, without storage reads: is any reviewed bank entry for the locale configured? */
export function goalListenManifestCovers(bindings: GoalListenAssetBindings, locale: string): boolean {
  const manifest = parseGoalListenManifest(bindings.GOAL_LISTEN_AUDIO_MANIFEST);
  return !!manifest && goalListenBank.some(item => item.audio.lang === locale && manifest.entries.has(item.id));
}

/** Call with the already eligible locale and server bindings. Checks one configured bank entry.
 * Missing or invalid data returns null. Storage exceptions propagate so callers can retry the same job.
 */
export async function selectGoalListenAssets(
  db: GoalListenAssetDb, bindings: GoalListenAssetBindings, locale: GoalListenLocale,
): Promise<VerifiedGoalListenAssets | null> {
  const manifest = parseGoalListenManifest(bindings.GOAL_LISTEN_AUDIO_MANIFEST);
  const bucket = bindings.UPLOADS;
  if (!manifest || !bucket) return null;
  const entry = goalListenBank.find(item => item.audio.lang === locale && manifest.entries.has(item.id));
  const digests = entry && manifest.entries.get(entry.id);
  if (!entry || !digests) return null;
  const pin = await makePin(entry, manifest);
  return pin && verifyPair(db, bucket, entry, pin, digests);
}

/** Use the pin from the validated lease snapshot and the raw draft audio before normalization.
 * Repeats the private reads on every call. Storage exceptions propagate.
 */
export async function resolveGoalListenAssets(
  db: GoalListenAssetDb, bindings: GoalListenAssetBindings,
  target: { locale: GoalListenLocale; pin: GoalListenAssetPin; audio: unknown },
): Promise<VerifiedGoalListenAssets | null> {
  const manifest = parseGoalListenManifest(bindings.GOAL_LISTEN_AUDIO_MANIFEST);
  const bucket = bindings.UPLOADS;
  if (!manifest || !bucket) return null;
  const entry = goalListenBank.find(item => item.id === target.pin.id && item.audio.lang === target.locale);
  const digests = entry && manifest.entries.get(entry.id);
  if (!entry || !digests || !audioSpec.safeParse(target.audio).success ||
      canonical(target.audio) !== canonical(entry.audio)) return null;
  const pin = await makePin(entry, manifest);
  if (!pin || target.pin.entrySha256 !== pin.entrySha256 || target.pin.manifestVersion !== pin.manifestVersion ||
      target.pin.manifestSha256 !== pin.manifestSha256) return null;
  return verifyPair(db, bucket, entry, pin, digests);
}
