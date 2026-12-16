import { ApiError } from '../api-error.ts';
import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { collectAiReleaseIndex } from './ai-release-index.ts';
import { publicReferenceAllowedSql } from './public-bundles.ts';
import { berlinKnowledgeWeek } from './weekly-schedule.mjs';

type WeeklyAiBindings = { LH_WEEKLY_AI_REFERENCES?: string; LH_WEEKLY_AI_REFERENCE_NOTEBOOK_ID?: string; ENVIRONMENT?: string };
type PilotScope = string | null;
export function weeklyAiPilotNotebook(env: WeeklyAiBindings): PilotScope | undefined {
  const notebook = env.LH_WEEKLY_AI_REFERENCE_NOTEBOOK_ID;
  if (typeof notebook === 'string' && notebook.length === 24 && /^sub_[a-f0-9]{20}$/.test(notebook)) return notebook;
  // No malformed or missing production binding falls back to a broad rollout.
  if (notebook === undefined && (env.ENVIRONMENT === 'local' || env.ENVIRONMENT === 'staging')) return null;
}
export const weeklyAiReferencesEnabled = (env: WeeklyAiBindings) =>
  env.LH_WEEKLY_AI_REFERENCES === 'true' && weeklyAiPilotNotebook(env) !== undefined;

// A designation here is local to this pilot. It does not declare a shared-reference topic or change authoring.
const ownerTables = `FROM subjects s JOIN user u ON u.id=s.learner_id
  JOIN learner_settings cfg ON cfg.user_id=u.id AND cfg.role='adult'`;
const adultOwner = `u.status='active' AND u.role IN ('learner','admin')
  AND NOT EXISTS(SELECT 1 FROM guardians g WHERE g.learner_id=u.id)`;
const sourceAllowed = `s.status='active' AND s.source_scope='supplemental' AND ${publicReferenceAllowedSql('s')}`;
const alreadyAi = `(s.topic_key='ai' OR (s.topic_key IS NULL AND s.legacy_track='AI'))`;
const ordinaryKnowledge = `s.legacy_track IS NULL AND s.system_kind IS NULL AND s.learning_purpose='knowledge'`;
const designated = `EXISTS(SELECT 1 FROM weekly_ai_reference_consents d
  WHERE d.subject_id=s.id AND d.learner_id=s.learner_id AND d.ai_designated=1)`;
const eligible = `${sourceAllowed} AND (${alreadyAi} OR (${ordinaryKnowledge} AND ${designated}))`;
const mayDesignate = `${sourceAllowed} AND ${ordinaryKnowledge} AND s.topic_key IS NOT 'ai'`;
const eligibleConsents = `FROM weekly_ai_reference_consents c JOIN
  (SELECT s.id,s.learner_id ${ownerTables} WHERE ${adultOwner} AND ${eligible}) allowed
  ON allowed.id=c.subject_id AND allowed.learner_id=c.learner_id WHERE c.opted_in_at IS NOT NULL`;
const pilotConsents = `${eligibleConsents} AND c.subject_id=coalesce(?,c.subject_id)`;
const matchingClaimConsents = `${pilotConsents} AND EXISTS(SELECT 1 FROM json_each(?) claimed
  WHERE json_extract(claimed.value,'$[0]')=c.subject_id
    AND json_extract(claimed.value,'$[1]')=c.version)`;

export type WeeklyAiReferences = {
  optedIn: boolean; eligible: boolean; version: number;
  designated?: true; canDesignate?: true;
  references: { tag: string; url: string; publishedAt: string; retrievedAt: string }[];
};

export async function readWeeklyAiReferences(db: Db, learnerId: string, subjectId: string, scope: PilotScope = null): Promise<WeeklyAiReferences | null> {
  if (scope !== null && scope !== subjectId) return null;
  const state = await db.prepare(`SELECT (${eligible}) AS eligible, (${mayDesignate}) AS canDesignate,
    c.version,c.opted_in_at AS optedInAt,c.ai_designated AS designated ${ownerTables}
    LEFT JOIN weekly_ai_reference_consents c ON c.subject_id=s.id AND c.learner_id=s.learner_id
    WHERE ${adultOwner} AND s.id=? AND s.learner_id=?`).bind(subjectId, learnerId)
    .first<{ eligible: number; version: number | null; optedInAt: string | null; designated: number | null; canDesignate: number }>();
  if (!state || (!state.eligible && !state.optedInAt && !state.canDesignate && !state.designated)) return null;
  const optedIn = state.optedInAt !== null;
  const eligibleNow = Boolean(state.eligible);
  const { results = [] } = optedIn && eligibleNow
    ? await db.prepare(`SELECT r.tag,r.url,r.published_at AS publishedAt,r.retrieved_at AS retrievedAt
        FROM weekly_ai_references r CROSS JOIN (SELECT c.opted_in_at ${eligibleConsents}
          AND c.subject_id=? AND c.learner_id=? AND c.version=?) consent
        WHERE r.published_at>consent.opted_in_at ORDER BY r.published_at DESC,r.tag LIMIT 10`)
      .bind(subjectId, learnerId, state.version).all<WeeklyAiReferences['references'][number]>()
    : {};
  return { optedIn, eligible: eligibleNow, version: state.version ?? 0, references: results,
    ...(state.designated===1 && {designated:true}), ...(state.canDesignate===1 && {canDesignate:true}) };
}

export async function setWeeklyAiConsent(db: Db, learnerId: string, subjectId: string, enabled: boolean, version: number,
  now = new Date(), options: { canonicalOnly?: boolean; scope?: PilotScope } = {}) {
  const grant = options.canonicalOnly ? `(${eligible}) AND ${alreadyAi}` : eligible;
  const state = await readWeeklyAiReferences(db, learnerId, subjectId, enabled ? options.scope : null);
  if (!state || (enabled && !state.eligible)) throw new ApiError(404, 'Sổ này chưa hỗ trợ nguồn tham khảo AI hằng tuần.');
  if (enabled && options.canonicalOnly && !await db.prepare(`SELECT 1 FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${alreadyAi}`)
    .bind(subjectId,learnerId).first())
    throw new ApiError(403,'Hãy mở sổ trong hồ sơ đang học để đồng ý.');
  if (state.version === version && state.optedIn === enabled) return;
  const change = await db.prepare(`INSERT INTO weekly_ai_reference_consents(subject_id,learner_id,version,opted_in_at)
    SELECT s.id,s.learner_id,1,? ${ownerTables} WHERE ${adultOwner} AND s.id=? AND s.learner_id=? AND (?=0 OR (${grant}))
      AND coalesce((SELECT c.version FROM weekly_ai_reference_consents c WHERE c.subject_id=s.id AND c.learner_id=s.learner_id),0)=?
    ON CONFLICT(subject_id) DO UPDATE SET version=weekly_ai_reference_consents.version+1,opted_in_at=excluded.opted_in_at
    WHERE weekly_ai_reference_consents.learner_id=excluded.learner_id
    RETURNING version`).bind(enabled ? now.toISOString() : null, subjectId, learnerId, Number(enabled), version).first();
  if (!change) throw new ApiError(409, 'Lựa chọn đã thay đổi. Hãy xem lại sổ rồi thử lại.', 'weekly-ai-reference-conflict');
}

export async function setWeeklyAiDesignation(db: Db, learnerId: string, subjectId: string, enabled: boolean, version: number, scope: PilotScope = null) {
  const state = await readWeeklyAiReferences(db, learnerId, subjectId, enabled ? scope : null);
  if (!state || (enabled ? !state.canDesignate : !state.designated))
    throw new ApiError(404,'Sổ này chưa hỗ trợ chọn nguồn tham khảo AI hằng tuần.');
  if (state.version === version && Boolean(state.designated) === enabled) return;
  // Central version is shared with the separate consent operation and the weekly claim.
  // Removing the designation withdraws authorization; re-adding always starts opted-out.
  const change = await db.prepare(`INSERT INTO weekly_ai_reference_consents(subject_id,learner_id,version,opted_in_at,ai_designated)
    SELECT s.id,s.learner_id,1,NULL,? ${ownerTables} WHERE ${adultOwner} AND s.id=? AND s.learner_id=?
      AND ((?=1 AND (${mayDesignate})) OR (?=0 AND ${designated}))
      AND coalesce((SELECT c.version FROM weekly_ai_reference_consents c WHERE c.subject_id=s.id AND c.learner_id=s.learner_id),0)=?
    ON CONFLICT(subject_id) DO UPDATE SET version=weekly_ai_reference_consents.version+1,
      opted_in_at=NULL,ai_designated=excluded.ai_designated
    WHERE weekly_ai_reference_consents.learner_id=excluded.learner_id
    RETURNING version`).bind(Number(enabled),subjectId,learnerId,Number(enabled),Number(enabled),version).first();
  if (!change) throw new ApiError(409,'Lựa chọn đã thay đổi. Hãy xem lại sổ rồi thử lại.', 'weekly-ai-reference-conflict');
}

export async function runWeeklyAiReferences(db: Db, scheduledAt: Date, fetcher = fetch, clock = () => new Date(), env?: WeeklyAiBindings) {
  const scope = env ? weeklyAiPilotNotebook(env) : null;
  if (env && (!weeklyAiReferencesEnabled(env) || scope === undefined)) return;
  const week = berlinKnowledgeWeek(scheduledAt);
  // Capture the active notebook versions in the same statement that takes the
  // claim. Keep the snapshot in this invocation only; never send it to GitHub.
  const claim = await db.prepare(`INSERT INTO weekly_ai_reference_runs(week,status)
    SELECT ?,'started' WHERE EXISTS(SELECT 1 ${pilotConsents})
    ON CONFLICT(week) DO NOTHING RETURNING
      (SELECT json_group_array(json_array(c.subject_id,c.version)) ${pilotConsents}) AS consents`)
    .bind(week,scope,scope).first<{ consents: string }>();
  if (!claim) return;

  let index: Awaited<ReturnType<typeof collectAiReleaseIndex>>;
  try {
    index = await collectAiReleaseIndex(fetcher, clock);
  } catch {
    await db.prepare(`UPDATE weekly_ai_reference_runs SET status='unavailable',checked_at=? WHERE week=? AND status='started'`)
      .bind(clock().toISOString(), week).run();
    return;
  }
  // Release identity, tag and URL give the same one-way dedupe across weeks. Leave
  // previously saved metadata untouched. Persist the verified receipt atomically.
  await db.batch([
    db.prepare(`INSERT INTO weekly_ai_references(release_id,tag,url,published_at,retrieved_at)
      SELECT json_extract(entry.value,'$.id'),json_extract(entry.value,'$.tag'),json_extract(entry.value,'$.url'),
        json_extract(entry.value,'$.publishedAt'),? FROM json_each(?) entry
      WHERE EXISTS(SELECT 1 ${matchingClaimConsents} AND json_extract(entry.value,'$.publishedAt')>c.opted_in_at)
      ON CONFLICT DO NOTHING`).bind(index.retrievedAt, JSON.stringify(index.citations), scope, claim.consents),
    db.prepare(`UPDATE weekly_ai_reference_runs SET
      status=CASE WHEN EXISTS(SELECT 1 ${matchingClaimConsents}) THEN 'verified' ELSE 'cancelled' END,
      checked_at=?, added_count=changes() WHERE week=? AND status='started'`).bind(scope, claim.consents, index.retrievedAt, week),
  ]);
}
