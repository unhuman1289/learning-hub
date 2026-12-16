import {localFractionConsentKey} from '../lesson-v2/local-fraction-grant.ts';
import { transferPreference } from '../ai-jobs/transfer-consent.ts';
import { ApiError } from '../api-error.ts';
import { DEFAULT_TARGET_MINUTES, MAX_TARGET_MINUTES, MIN_TARGET_MINUTES } from '../study-sql.ts';
import type { Db } from '../subjects/service.ts';

export type LearnerSettings = {
  dailyTargetMinutes: number;
  displayName: string | null;
  explainLanguage: string;
  preferences: Record<string, unknown>;
  aiBudget: Record<string, number> | null;
  /** Wishes for style and context that reach the AI runners (L5.5); data, not instructions. */
  personalPrompt: string;
  avatar: string;
};
export type SettingsPatch = Partial<LearnerSettings>;

type Row = {
  daily_target_minutes: number;
  display_name: string | null;
  explain_language: string;
  preferences: string;
  ai_budget: string | null;
  personal_prompt: string | null;
  avatar: string | null;
};

const budgetKeys = new Set(['assessPerDay', 'recheckPerDay', 'requestNowPerDay', 'extraPerDay']);
const languages = new Set(['vi', 'de', 'en']);
const bad = (message: string) => new ApiError(400, message);
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export async function readSettings(db: Db, learnerId: string): Promise<LearnerSettings> {
  const row = await db
    .prepare(
      'SELECT daily_target_minutes, display_name, explain_language, preferences, ai_budget, personal_prompt, avatar FROM learner_settings WHERE user_id = ?',
    )
    .bind(learnerId)
    .first<Row>();
  const preferences = row ? JSON.parse(row.preferences) : {};
  delete preferences[transferPreference];
  delete preferences[localFractionConsentKey];
  return {
    dailyTargetMinutes: row?.daily_target_minutes ?? DEFAULT_TARGET_MINUTES,
      displayName: row?.display_name ?? null,
    explainLanguage: row?.explain_language ?? 'vi',
    preferences,
    aiBudget: row?.ai_budget ? JSON.parse(row.ai_budget) : null,
    personalPrompt: row?.personal_prompt ?? '',
    avatar: row?.avatar ?? '',
  };
}

/** Guardian links and account roles are managed separately. */
export function parseSettingsPatch(body: unknown): SettingsPatch {
  if (!isRecord(body)) throw bad('Cài đặt không hợp lệ.');
  const allowedKeys = new Set(['dailyTargetMinutes', 'displayName', 'explainLanguage', 'preferences', 'aiBudget', 'personalPrompt', 'avatar']);
  const unknownKey = Object.keys(body).find((key) => !allowedKeys.has(key));
  if (unknownKey) throw bad(`Không sửa được trường ${unknownKey}.`);
  const patch: SettingsPatch = {};
  if ('dailyTargetMinutes' in body) {
    const value = body.dailyTargetMinutes;
    if (!Number.isInteger(value) || (value as number) < MIN_TARGET_MINUTES || (value as number) > MAX_TARGET_MINUTES)
      throw bad(`Mục tiêu cần từ ${MIN_TARGET_MINUTES} đến ${MAX_TARGET_MINUTES} phút.`);
    patch.dailyTargetMinutes = value as number;
  }
  if ('displayName' in body) {
    if (body.displayName === null) patch.displayName = null;
    else if (typeof body.displayName === 'string' && body.displayName.trim().length >= 1 && body.displayName.trim().length <= 40)
      patch.displayName = body.displayName.trim();
    else throw bad('Biệt danh cần 1–40 ký tự.');
  }
  if ('explainLanguage' in body) {
    if (!languages.has(body.explainLanguage as string)) throw bad('Ngôn ngữ giải thích không hợp lệ.');
    patch.explainLanguage = body.explainLanguage as string;
  }
  if ('preferences' in body) {
    if (!isRecord(body.preferences) || JSON.stringify(body.preferences).length > 2048) throw bad('Sở thích học tối đa 2 KB.');
    if ((Object.hasOwn(body.preferences, transferPreference) || Object.hasOwn(body.preferences,localFractionConsentKey))) throw bad('Thay đổi tùy chọn này trong cài đặt của sổ.');
    patch.preferences = body.preferences;
  }
  if ('aiBudget' in body) {
    if (body.aiBudget === null) patch.aiBudget = null;
    else if (
      isRecord(body.aiBudget) &&
      Object.entries(body.aiBudget).every(
        ([key, value]) => budgetKeys.has(key) && Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 100,
      )
    ) {
      patch.aiBudget = body.aiBudget as Record<string, number>;
    } else throw bad('Ngân sách AI không hợp lệ.');
  }
  if ('personalPrompt' in body) {
    if (typeof body.personalPrompt !== 'string' || body.personalPrompt.length > 4000) throw bad('Prompt cá nhân tối đa 4000 ký tự.');
    patch.personalPrompt = body.personalPrompt.trim();
  }
  if ('avatar' in body) {
    if (typeof body.avatar !== 'string' || !/^[\p{Extended_Pictographic}\p{L}\p{N}\u200d\ufe0f]{0,8}$/u.test(body.avatar.trim()))
      throw bad('Biểu tượng tối đa vài ký tự hoặc emoji.');
    patch.avatar = body.avatar.trim();
  }
  if (!Object.keys(patch).length) throw bad('Không có gì để sửa.');
  return patch;
}

type ProfileExpected = Pick<SettingsPatch, 'displayName' | 'explainLanguage' | 'personalPrompt'> & {
  replaceAudioWithText?: boolean;
};

/** A profile form can fence its edits against the values it originally displayed. */
export function parseSettingsRequest(body: unknown) {
  if (!isRecord(body) || !Object.hasOwn(body, 'expected')) return { patch: parseSettingsPatch(body) };
  const { expected, ...changes } = body;
  const patch = parseSettingsPatch(changes);
  if (!isRecord(expected)) throw bad('Phiên bản cài đặt không hợp lệ.');
  const { replaceAudioWithText, ...scalars } = expected;
  if (Object.keys(scalars).some(key => !['displayName', 'explainLanguage', 'personalPrompt'].includes(key) || !Object.hasOwn(patch, key))
      || (Object.hasOwn(expected, 'replaceAudioWithText') &&
        (typeof replaceAudioWithText !== 'boolean' || !Object.hasOwn(patch.preferences ?? {}, 'replaceAudioWithText')))) {
    throw bad('Phiên bản cài đặt không hợp lệ.');
  }
  return { patch, expected: {
    ...(Object.keys(scalars).length ? parseSettingsPatch(scalars) : {}),
    ...(typeof replaceAudioWithText === 'boolean' ? { replaceAudioWithText } : {}),
  } satisfies ProfileExpected };
}

export async function updateSettings(db: Db, learnerId: string, patch: SettingsPatch, now = new Date(), expected?: ProfileExpected) {
  const preferences = patch.preferences && { ...patch.preferences };
  if (preferences) for (const key of [...Object.values(SEEN_HINTS), transferPreference, localFractionConsentKey]) delete preferences[key];
  const fields = [
    ['daily_target_minutes', patch.dailyTargetMinutes],
    ['display_name', patch.displayName],
    ['explain_language', patch.explainLanguage],
    ['preferences', preferences && JSON.stringify(preferences)],
    ['ai_budget', patch.aiBudget == null ? patch.aiBudget : JSON.stringify(patch.aiBudget)],
    ['personal_prompt', patch.personalPrompt],
    ['avatar', patch.avatar],
  ] as const;
  const changed = fields.filter(([column, value]) => value !== undefined &&
    (column !== 'preferences' || Object.keys(preferences ?? {}).length));
  if (!changed.length) return readSettings(db, learnerId);

  // Replace only the named top-level keys, preserving JSON nulls, booleans and nested values.
  const mergePreferences = `(SELECT json_group_object(key, json(CASE type
    WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
    WHEN 'array' THEN value WHEN 'object' THEN value ELSE json_quote(value) END))
    FROM (
      SELECT key, value, type FROM json_each(learner_settings.preferences)
        WHERE key NOT IN (SELECT key FROM json_each(excluded.preferences))
      UNION ALL SELECT key, value, type FROM json_each(excluded.preferences)
    ))`;
  const columns = changed.map(([column]) => column);
  const updated = columns.map(column =>
    `${column} = ${column === 'preferences' ? mergePreferences : 'excluded.' + column}`);
  const insertsTarget = columns.includes('daily_target_minutes');
  const guards = [
    ['display_name IS ?', expected?.displayName],
    ['explain_language IS ?', expected?.explainLanguage],
    ["COALESCE(personal_prompt, '') IS ?", expected?.personalPrompt],
    ["(json_type(preferences, '$.replaceAudioWithText') IS 'true') IS ?", expected?.replaceAudioWithText === undefined
      ? undefined : Number(expected.replaceAudioWithText)],
  ].filter(([, value]) => value !== undefined);
  const where = guards.length ? ' WHERE ' + guards.map(([condition]) => condition).join(' AND ') : '';
  const result = await db.prepare(`INSERT INTO learner_settings (user_id, updated, ${insertsTarget ? '' : 'daily_target_minutes, '}${columns.join(', ')})
    VALUES (?, ?, ${insertsTarget ? '' : '?, '}${columns.map(() => '?').join(', ')})
    ON CONFLICT(user_id) DO UPDATE SET updated = excluded.updated, ${updated.join(', ')}${where}`)
    .bind(learnerId, now.toISOString(), ...(insertsTarget ? [] : [DEFAULT_TARGET_MINUTES]), ...changed.map(([, value]) => value), ...guards.map(([, value]) => value))
    .run();
  if (guards.length && !result.meta.changes) throw new ApiError(409, 'Hồ sơ đã đổi ở nơi khác. Mở lại cài đặt trước khi lưu.');
  return readSettings(db, learnerId);
}

/** UI hints a learner has already seen. Stored in `preferences` but kept out of model context. */
export const SEEN_HINTS = { pageEdge: 'pageEdgeHintSeen' } as const;
export type SeenHint = keyof typeof SEEN_HINTS;
export const isSeenHint = (value: unknown): value is SeenHint => typeof value === 'string' && Object.hasOwn(SEEN_HINTS, value);

/** The learner has not yet dismissed this hint. */
export const showsHint = (settings: LearnerSettings, hint: SeenHint) => settings.preferences[SEEN_HINTS[hint]] !== true;

/**
 * Remembers that the learner saw a hint in one statement so concurrent settings edits are preserved.
 */
export async function markHintSeen(db: Db, learnerId: string, hint: SeenHint, now = new Date()) {
  const key = SEEN_HINTS[hint];
  await db
    .prepare(
      `INSERT INTO learner_settings (user_id, daily_target_minutes, updated, preferences) VALUES (?, ?, ?, json_object(?, json('true')))
    ON CONFLICT(user_id) DO UPDATE SET preferences = json_set(preferences, '$.' || ?, json('true')), updated = excluded.updated`,
    )
    .bind(learnerId, DEFAULT_TARGET_MINUTES, now.toISOString(), key, key)
    .run();
}

export async function setListeningVoice(db: Db, learnerId: string, voice: 'f' | 'm', now = new Date()) {
  await db.prepare(
    `INSERT INTO learner_settings (user_id,daily_target_minutes,updated,preferences) VALUES (?,?,?,json_object('listeningVoice',?))
     ON CONFLICT(user_id) DO UPDATE SET preferences=json_set(preferences,'$.listeningVoice',?),updated=excluded.updated`,
  ).bind(learnerId, DEFAULT_TARGET_MINUTES, now.toISOString(), voice, voice).run();
}

/** Learning preferences without UI bookkeeping, for model context. */
export function learningPreferences(preferences: unknown) {
  if (!isRecord(preferences)) return preferences;
  const hidden = new Set<string>([...Object.values(SEEN_HINTS), transferPreference, localFractionConsentKey]);
  return Object.fromEntries(Object.entries(preferences).filter(([key]) => !hidden.has(key)));
}
