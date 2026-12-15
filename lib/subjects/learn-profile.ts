import { ApiError } from '../api-error.ts';
import type { EvidenceDb } from '../evidence/submit.ts';
import { berlinKnowledgeWeek } from '../knowledge/weekly-schedule.mjs';
import { deploymentPin, pendingChoice, profileAccess, learnProfileAuthorPin, learnProfileBookSql, learnProfilePin, learnProfileReceiptPrefix, type BriefBindings } from './learn-profile-scope.ts';
import { independentBriefAssessmentSql as assessmentSql } from './brief-evidence.ts';
import type { Db } from './service.ts';

const unassigned = `r.learner_id=s.learner_id AND r.subject_id=s.id AND r.status='planned' AND r.opened_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM learning_lessons l
    WHERE l.user_id=r.learner_id AND l.subject_id=r.subject_id AND l.roadmap_step_id=r.id)`;
export const learnProfileNextStep = `SELECT r.id FROM roadmap_steps r WHERE ${unassigned} ORDER BY r.ord,r.id LIMIT 1`;

type BriefAssessment = { scoredAttempts: number; meanPercent: number | null };
function summary(evidence: string): BriefAssessment {
  const [, scoredAttempts, total] = JSON.parse(evidence) as [string, number, number];
  return { scoredAttempts, meanPercent: scoredAttempts ? Math.round(total * 100 / scoredAttempts) : null };
}

type Pin = NonNullable<ReturnType<typeof learnProfilePin>>;
const eligibleBook = (env: BriefBindings) => learnProfileBookSql('s',!!env.choice);
const weekEnabled = (env: BriefBindings) => env.NOTEBOOK_LEARN_PROFILE_MANUAL === undefined && env.NOTEBOOK_LEARN_PROFILE_WEEKLY === '1';

type Snapshot = {
  epoch: string; formNonce: string | null; activationCurrent: number;
  choosing: number; revision: number; assessment: string; optIn: number | null; weekly: number | null; consent: string | null;
  stepId: string | null; stepTitle: string | null; stepRevision: number | null;
  token: string | null; practice: string | null; reviewedAt: string | null;
  scheduled: number;
};
export function learnProfileFormPrefix(env: BriefBindings) {
  const author = deploymentPin(env);
  if (author?.manual && env.choice) return `profile-choice-v1:${env.choice.binding}:`;
  if (author?.manual) return `profile-manual-v1:${author.deployment}:${author.commit}:${author.activation}:`;
  return author ? `profile-v3:${author.deployment}:${author.commit}:${author.activation}:` : 'profile-v3:local-review:';
}
export const learnProfilePractice = {
  guided: 'Xem một ví dụ có hướng dẫn, sau đó tự làm một bài tương tự và đối chiếu kết quả.',
  independent: 'Tự làm một bài về bước này, sau đó đối chiếu kết quả và giải thích cách làm.',
} as const;

export type LearnProfileState = {
  epoch: string; formKey: string; choosing?: boolean;
  revision: number; optedIn: boolean; weekly: boolean; weeklyAvailable: boolean;
  authorAvailable: boolean; authorAllowed: boolean;
  assessment: BriefAssessment; stepTitle: string | null;
  guidance: { practice: string; reviewedAt: string } | null;
};
export type LearnProfileResult = LearnProfileState & {
  status: 'updated' | 'current' | 'disabled' | 'insufficient_evidence' | 'no_future_step' | 'weekly_limit';
};

function missing() { return new ApiError(404, 'Không tìm thấy Hồ sơ học.'); }
function stale() { return new ApiError(409, 'Sổ vừa thay đổi. Tải lại Hồ sơ học rồi thử lại.', 'brief_stale'); }

function ownerPin(env: BriefBindings, owner: string, id: string) {
  const pin = learnProfilePin(env);
  if (!pin || pin.learnerId !== owner || pin.subjectId !== id) throw missing();
  return pin;
}

const activeEpochField = (field: 'epoch' | 'form_nonce') => `(SELECT e.${field}
  FROM notebook_learn_epochs e WHERE e.subject_id=s.id AND e.generation>0
  ORDER BY e.generation DESC LIMIT 1)`;
export const learnProfileActiveEpoch = activeEpochField('epoch');
export const learnProfileActiveNonce = activeEpochField('form_nonce');

// Record a new configured epoch when it is first observed. A previous epoch
// keeps its original generation and cannot become current again.
async function observeEpoch(db: Db, env: BriefBindings, pin: Pin) {
  const activation = profileAccess(env);
  await db.prepare(`INSERT INTO notebook_learn_epochs (subject_id,epoch,generation,form_nonce)
    SELECT s.id,?,1+COALESCE((SELECT max(e.generation) FROM notebook_learn_epochs e WHERE e.subject_id=s.id),0),lower(hex(randomblob(16)))
    FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${eligibleBook(env)} AND ${learnProfileActiveEpoch} IS NOT ?
      AND ${activation.sql}
    ON CONFLICT(subject_id,epoch) DO NOTHING`)
    .bind(pin.epoch, pin.subjectId, pin.learnerId, pin.epoch, ...activation.bindings).run();
}

export const currentLearnProfileGuidance = `b.subject_revision=s.revision AND b.consent_token=p.consent_token AND p.opt_in=1
  AND b.step_id=r.id AND b.step_revision=r.revision AND b.assessment=(${assessmentSql})`;

async function snapshot(db: Db, env: BriefBindings, pin: Pin, week?: string) {
  const activation = profileAccess(env,true);
  const pending = env.choice ? pendingChoice(env) : null;
  // Manual discovery is read-only. Until consent, skip both the grade aggregate
  // and the roadmap lookup, even when a prior activation left a stored grant.
  const allowed = deploymentPin(env)?.manual ? 'p.opt_in=1' : '1';
  const row = await db.prepare(`SELECT s.revision, ${learnProfileActiveEpoch} AS epoch, ${learnProfileActiveNonce} AS formNonce,
    (${activation.sql}) AS activationCurrent, (${pending?.sql ?? "0"}) AS choosing,
    CASE WHEN ${allowed} THEN (${assessmentSql}) ELSE json_array('off',0,0) END AS assessment, p.opt_in AS optIn, p.weekly,
    p.consent_token AS consent, r.id AS stepId, r.title AS stepTitle, r.revision AS stepRevision,
    b.token, b.practice, b.reviewed_at AS reviewedAt,
    EXISTS(SELECT 1 FROM notebook_learn_guidance w WHERE w.subject_id=s.id AND w.week=?) AS scheduled
    FROM subjects s
    LEFT JOIN notebook_learn_profiles p ON p.subject_id=s.id AND p.epoch=?
      AND instr(p.consent_token, ? || ${learnProfileActiveNonce} || ':')=1
    LEFT JOIN roadmap_steps r ON r.id=CASE WHEN ${allowed} THEN (${learnProfileNextStep}) END
    LEFT JOIN notebook_learn_guidance b ON b.subject_id=s.id AND CASE WHEN ${allowed} THEN ${currentLearnProfileGuidance} END
    WHERE s.id=? AND s.learner_id=? AND ${eligibleBook(env)}`)
    .bind(...activation.bindings, ...(pending?.bindings ?? []), week ?? null, pin.epoch, learnProfileFormPrefix(env), pin.subjectId, pin.learnerId).first<Snapshot>();
  if (!row) throw missing();
  if (!row.activationCurrent || row.epoch !== pin.epoch || !row.formNonce) throw stale();
  return { ...row, formNonce: row.formNonce, formKey: learnProfileFormPrefix(env) + row.formNonce };
}

function view(env: BriefBindings, row: Snapshot & { formKey: string }): LearnProfileState {
  const authorAvailable = !!learnProfileAuthorPin(env);
  return {
    ...(row.choosing && { choosing:true }),
    revision: row.revision, epoch: row.epoch, formKey: row.formKey,
    optedIn: row.optIn === 1, weekly: row.weekly === 1, weeklyAvailable: weekEnabled(env),
    authorAvailable,
    authorAllowed: row.optIn === 1 && authorAvailable && !!row.consent?.startsWith(row.formKey + ':author:'),
    assessment: summary(row.assessment), stepTitle: row.stepTitle,
    guidance: row.practice && row.reviewedAt ? { practice: row.practice, reviewedAt: row.reviewedAt } : null,
  };
}

export async function readLearnProfile(db: Db, env: BriefBindings, owner: string, id: string) {
  const pin = ownerPin(env, owner, id);
  if (!deploymentPin(env)?.manual) await observeEpoch(db, env, pin);
  return view(env, await snapshot(db, env, pin));
}

export async function saveLearnProfile(db: EvidenceDb, env: BriefBindings, owner: string, id: string,
  input: { revision: number; epoch: string; formKey: string; optedIn: boolean; weekly: boolean; authorAllowed?: boolean }) {
  const pin = ownerPin(env, owner, id);
  if (input.epoch !== pin.epoch) throw stale();
  const before = await snapshot(db, env, pin);
  if (before.revision !== input.revision || before.formKey !== input.formKey) throw stale();
  if (input.weekly && (!input.optedIn || !weekEnabled(env))) throw new ApiError(400, 'Lịch rà soát tuần chưa được bật.');
  const current = view(env, before);
  const previousAuthor = current.authorAllowed;
  const allowAuthor = input.optedIn && (input.authorAllowed ?? previousAuthor);
  if (input.authorAllowed === true && (!current.optedIn || !input.optedIn || !current.authorAvailable))
    throw new ApiError(400, 'Chưa thể dùng đề xuất để soạn bài.');
  if (Boolean(before.optIn) === input.optedIn && Boolean(before.weekly) === input.weekly && previousAuthor === allowAuthor)
    return current;
  const consent = before.formKey + (allowAuthor ? ':author:' : ':review:') + crypto.randomUUID();
  const stamp = new Date().toISOString();
  const activation = profileAccess(env);
  // The first explicit opt-in appends the chosen book to the immutable ledger
  // in the same D1 transaction. A competing tab cannot claim the inactive head.
  const choice = env.choice;
  const claim = choice && before.choosing && input.optedIn ? pendingChoice(env) : null;
  await db.batch([
    ...(choice && claim ? [db.prepare(`INSERT INTO notebook_learn_activations
      (deployment_id,activation_id,previous_id,app_commit,learner_id,subject_id,epoch)
      SELECT ?,?,?,?,s.learner_id,s.id,? FROM subjects s WHERE s.id=? AND s.learner_id=?
        AND ${eligibleBook(env)} AND s.revision=? AND ${learnProfileActiveEpoch}=? AND ${learnProfileActiveNonce}=?
        AND ${choice.sql} AND ${claim.sql}`)
      .bind(env.DEPLOYMENT_ID,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION,choice.previous,env.APP_COMMIT,
        pin.epoch,id,owner,before.revision,pin.epoch,before.formNonce,...choice.params,...claim.bindings)] : []),
    db.prepare(`INSERT INTO notebook_learn_profiles (subject_id,opt_in,weekly,epoch,consent_token)
      SELECT s.id,?,?,?,? FROM subjects s WHERE s.id=? AND s.learner_id=? AND ${eligibleBook(env)} AND s.revision=?
        AND ${learnProfileActiveEpoch}=? AND ${learnProfileActiveNonce}=? AND ${activation.sql}
      ON CONFLICT(subject_id) DO UPDATE SET opt_in=excluded.opt_in, weekly=excluded.weekly,
        epoch=excluded.epoch, consent_token=excluded.consent_token`)
      .bind(Number(input.optedIn), Number(input.weekly), pin.epoch, consent, id, owner, before.revision, pin.epoch, before.formNonce,
        ...activation.bindings),
    db.prepare(`UPDATE subjects SET revision=revision+1,updated_at=? WHERE id=? AND learner_id=? AND revision=?
      AND EXISTS(SELECT 1 FROM notebook_learn_profiles p WHERE p.subject_id=subjects.id AND p.consent_token=?)`)
      .bind(stamp, id, owner, before.revision, consent),
  ]);
  const after = await snapshot(db, env, pin);
  if (after.consent !== consent) throw stale();
  return view(env, after);
}

export async function reviewLearnProfile(db: EvidenceDb, env: BriefBindings, owner: string, id: string,
  options: { now?: Date; expectedRevision?: number; expectedEpoch?: string; expectedFormKey?: string; week?: string }): Promise<LearnProfileResult> {
  const pin = ownerPin(env, owner, id);
  if (options.expectedEpoch !== undefined && options.expectedEpoch !== pin.epoch) throw stale();
  const before = await snapshot(db, env, pin, options.week);
  if (options.expectedFormKey !== undefined && options.expectedFormKey !== before.formKey) throw stale();
  const state = view(env, before);
  const revision = options.expectedRevision;
  if (revision !== undefined && revision !== before.revision &&
      !(state.guidance && revision === before.revision - 1)) throw stale();
  if (!state.optedIn || (options.week && (!state.weekly || !weekEnabled(env)))) return { ...state, status: 'disabled' };
  if (state.guidance) return { ...state, status: 'current' };
  if (state.assessment.meanPercent === null) return { ...state, status: 'insufficient_evidence' };
  if (before.scheduled) return { ...state, status: 'weekly_limit' };
  if (!before.stepId || before.stepRevision === null) return { ...state, status: 'no_future_step' };
  // Derive guidance from independent original grades without reading answers or feedback.
  const practice = state.assessment.meanPercent < 80 ? learnProfilePractice.guided : learnProfilePractice.independent;
  const stamp = (options.now ?? new Date()).toISOString();
  const token = learnProfileReceiptPrefix + crypto.randomUUID();
  const ownsWrite = 'EXISTS(SELECT 1 FROM notebook_learn_guidance WHERE subject_id=? AND token=?)';
  const activation = profileAccess(env);
  await db.batch([
    db.prepare(`INSERT INTO notebook_learn_guidance
      (subject_id,subject_revision,token,consent_token,step_id,step_revision,assessment,practice,week,reviewed_at)
      SELECT s.id,s.revision+1,?,p.consent_token,r.id,r.revision+1,?,?,?,? FROM subjects s
      JOIN notebook_learn_profiles p ON p.subject_id=s.id
      JOIN roadmap_steps r ON r.id=(${learnProfileNextStep})
      WHERE s.id=? AND s.learner_id=? AND ${eligibleBook(env)} AND s.revision=?
        AND p.epoch=? AND p.epoch=${learnProfileActiveEpoch} AND p.opt_in=1 AND p.consent_token=? AND (? IS NULL OR p.weekly=1)
        AND ${learnProfileActiveNonce}=? AND ${activation.sql}
        AND r.id=? AND r.revision=? AND (${assessmentSql})=?
      ON CONFLICT DO NOTHING`)
      .bind(token, before.assessment, practice, options.week ?? null, stamp, id, owner, before.revision,
        pin.epoch, before.consent, options.week ?? null, before.formNonce, ...activation.bindings,
        before.stepId, before.stepRevision, before.assessment),
    db.prepare(`UPDATE roadmap_steps SET revision=revision+1,updated_at=? WHERE id=? AND learner_id=? AND subject_id=? AND ${ownsWrite}`)
      .bind(stamp, before.stepId, owner, id, id, token),
    db.prepare(`UPDATE subjects SET revision=revision+1,updated_at=? WHERE id=? AND learner_id=? AND ${ownsWrite}`)
      .bind(stamp, id, owner, id, token),
  ]);
  const after = await snapshot(db, env, pin, options.week);
  if (after.token === token) return { ...view(env, after), status: 'updated' };
  if (after.revision === before.revision + 1 && after.consent === before.consent &&
      after.assessment === before.assessment && after.stepId === before.stepId && after.token)
    return { ...view(env, after), status: 'current' };
  throw stale();
}

export async function reviewWeeklyLearnProfile(db: EvidenceDb, env: BriefBindings, now: Date) {
  const pin = learnProfilePin(env);
  if (!pin || !weekEnabled(env)) return;
  await observeEpoch(db, env, pin);
  const activation = profileAccess(env);
  const enrolled = await db.prepare(`SELECT 1 FROM notebook_learn_profiles p JOIN subjects s ON s.id=p.subject_id
    WHERE p.subject_id=? AND s.learner_id=? AND p.epoch=? AND p.epoch=${learnProfileActiveEpoch} AND p.weekly=1
      AND instr(p.consent_token, ? || ${learnProfileActiveNonce} || ':')=1 AND ${eligibleBook(env)} AND ${activation.sql}`)
    .bind(pin.subjectId, pin.learnerId, pin.epoch, learnProfileFormPrefix(env), ...activation.bindings).first();
  if (enrolled) return reviewLearnProfile(db, env, pin.learnerId, pin.subjectId, { now, week: berlinKnowledgeWeek(now) });
}
