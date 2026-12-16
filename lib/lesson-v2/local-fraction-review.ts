import {addDays,normalizeErrorLabel} from '../learner-model/rules.ts';
import {berlinDay} from '../daily-policy.ts';
import type {Db} from '../subjects/service.ts';
import type {LocalFractionExercise} from './local-fraction-review-question.ts';
import {detectNotebookOnly} from '../subjects/source-scope.ts';
import {hasLocalFractionConsent,type LocalFractionGrant} from './local-fraction-grant.ts';
import {promptHash} from './store.ts';

/** First-party, fixed content only; nothing in this module creates a job or calls a provider. */
const fractionCases = [
  { id:'cross-5-8-v1', left:[5,8], right:[7,10] },
  { id:'cross-5-6-v1', left:[5,6], right:[6,11] },
  { id:'cross-3-7-v1', left:[3,7], right:[4,11] },
] as const;
type FractionCase = (typeof fractionCases)[number];
const labelNorm=normalizeErrorLabel('So sánh phân số chỉ theo tử số');

type Pin = {guardian:string;learner:string;subject:string;linkedAt:string};
const account=/^[a-zA-Z0-9_-]{1,128}$/;
const notebook=/^sub_[a-f0-9]{20}$/;
const iso=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function localFractionPin(raw:string|undefined, learner:string, subject:string):Pin|undefined {
  if (!raw || raw.length>512) return;
  let pin;
  try { pin=JSON.parse(raw); } catch { return; }
  if (!pin || typeof pin!=='object' || Object.keys(pin).length!==4 ||
      typeof pin.guardian!=='string' || !account.test(pin.guardian) ||
      typeof pin.learner!=='string' || !account.test(pin.learner) ||
      typeof pin.subject!=='string' || !notebook.test(pin.subject) ||
      typeof pin.linkedAt!=='string' || !iso.test(pin.linkedAt) ||
      pin.guardian===pin.learner || pin.learner!==learner || pin.subject!==subject) return;
  return {guardian:pin.guardian,learner,subject,linkedAt:pin.linkedAt};
}

function questionText(c:FractionCase) {
  return `So sánh ${c.left[0]}/${c.left[1]} và ${c.right[0]}/${c.right[1]} bằng tích chéo.`;
}

/** Placement uses finalized unaided evidence for the same skill and literal reviewed error, on two completed Berlin days. */
export async function dueLocalFractionReview(db:Db,pin:Pin|LocalFractionGrant,now=new Date()):Promise<LocalFractionExercise|undefined> {
  const day=berlinDay(now);
  const exactGrant='adult' in pin;
  if (exactGrant && !await hasLocalFractionConsent(db,pin)) return;
  const scope=await db.prepare(`SELECT s.source_scope,s.opening_brief,s.goal,s.instructions
    FROM subjects s JOIN learner_settings cfg ON cfg.user_id=s.learner_id
    JOIN user k ON k.id=s.learner_id AND k.status='active'
    ${exactGrant?'':`JOIN guardians link ON link.learner_id=s.learner_id AND link.guardian_id=? AND link.created_at=?
      JOIN user guard ON guard.id=link.guardian_id AND guard.status='active'
      JOIN learner_settings parent ON parent.user_id=guard.id AND parent.role='adult'`}
    WHERE s.learner_id=? AND s.id=? AND cfg.role='child' AND s.status='active'
      AND s.system_kind IS NULL AND s.legacy_track IS NULL AND s.template='skill'
      AND s.sensitivity='normal' AND s.target_language IS NULL AND coalesce(s.source_scope_review_pending,0)=0
      ${exactGrant?`AND (s.learning_purpose='knowledge' OR s.learning_purpose IS NULL)
        AND (s.source_scope='supplemental' OR s.source_scope IS NULL)`:
        "AND s.learning_purpose='knowledge' AND s.source_scope='supplemental'"}`)
    .bind(...(exactGrant?[]:[pin.guardian,pin.linkedAt]),pin.learner,pin.subject)
    .first<{source_scope:string|null;opening_brief:string|null;goal:string;instructions:string|null}>();
  if (!scope || (!scope.source_scope && detectNotebookOnly([scope.opening_brief,scope.goal,scope.instructions].filter(Boolean).join('\n')))) return;
  const {results}=await db.prepare(`SELECT p.skill_id AS skill,a.day,g.errors
    FROM error_patterns p
    JOIN skills sk ON sk.id=p.skill_id AND sk.subject_id=p.subject_id AND sk.learner_id=p.learner_id AND sk.status='active'
    JOIN attempts a ON a.learner_id=p.learner_id AND a.subject_id=p.subject_id
      AND EXISTS(SELECT 1 FROM json_each(a.skill_ids) WHERE value=p.skill_id)
    JOIN learning_lessons l ON l.id=a.lesson_id AND l.user_id=a.learner_id AND l.subject_id=a.subject_id AND l.completed_at IS NOT NULL
    JOIN submissions sub ON sub.id=a.submission_id AND sub.lesson_id=a.lesson_id AND sub.learner_id=a.learner_id AND sub.status='graded'
    JOIN lesson_items item ON item.lesson_id=a.lesson_id AND item.item_id=a.item_id AND item.learner_id=a.learner_id AND item.subject_id=a.subject_id
    JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id AND g.superseded_by IS NULL
    WHERE p.learner_id=? AND p.subject_id=? AND p.label_norm=? AND p.category='application'
      AND p.confidence='confirmed' AND p.status IN ('open','improving')
      AND a.day BETWEEN ? AND ? AND a.status='graded' AND a.attempt_no=1 AND a.support='none'
      AND a.tutor_evidence='none' AND a.context='lesson' AND a.stimulus='text' AND item.stimulus='text'
      AND item.flag IS NULL AND item.stage NOT IN ('guided','retrieval')
      AND g.result IN ('partial','incorrect')
      AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.status IN ('open','rechecking','needs_human'))
    ORDER BY a.day DESC,a.id LIMIT 120`)
    .bind(pin.learner,pin.subject,labelNorm,addDays(day,-28),addDays(day,-1)).all<{skill:string;day:string;errors:string}>();
  const slots=new Map<string,Set<string>>();
  for (const row of results ?? []) {
    let errors:unknown;
    try { errors=JSON.parse(row.errors); } catch { continue; }
    if (!Array.isArray(errors) || !errors.some(e=>e && !e.unverified && (!e.skillId || e.skillId===row.skill) &&
        e.category==='application' && typeof e.label==='string' && normalizeErrorLabel(e.label)===labelNorm)) continue;
    const days=slots.get(row.skill) ?? new Set<string>();
    days.add(row.day);
    slots.set(row.skill,days);
  }
  if (![...slots.values()].some(dates=>dates.size>=2 && [...dates].every(at=>at <= addDays(day,-5)))) return;
  const hashes=await Promise.all(fractionCases.map(c=>promptHash(questionText(c))));
  const {results:existing}=await db.prepare(`SELECT DISTINCT prompt_hash FROM lesson_items
    WHERE learner_id=? AND subject_id=? AND prompt_hash IN (SELECT value FROM json_each(?))`)
    .bind(pin.learner,pin.subject,JSON.stringify(hashes)).all<{prompt_hash:string}>();
  const used=new Set((existing ?? []).map(row=>row.prompt_hash));
  const options=fractionCases.filter((_,i)=>!used.has(hashes[i]));
  if (!options.length || (exactGrant && !await hasLocalFractionConsent(db,pin))) return;
  // Stable inside the same ISO day; no analytics or independent mastery is derived from this preview.
  return options[Number(day.replaceAll('-','')) % options.length];
}
