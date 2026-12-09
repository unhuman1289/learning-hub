import type {Db} from '../subjects/service.ts';
import type {RoadmapStep} from './types.ts';
import {listSteps} from './store.ts';
import {reasons,type ReasonCode} from './reasons.ts';

export async function readRoadmapProgress(db:Db,learnerId:string,subjectId:string,knownSteps?:RoadmapStep[]){
 const steps=(knownSteps??await listSteps(db,learnerId,subjectId)).filter(step=>step.status!=='retired');
 if(!steps.length)return null;
 const current=steps.find(step=>step.status==='open'||step.status==='practising');
 const done=steps.filter(step=>step.status==='passed'||step.status==='placed');
 const next=steps.filter(step=>step.status==='planned').slice(0,3);
 const relevantIds = [...(current ? [current] : []), ...next].map(step => step.id);
 const missing = relevantIds.length ? db.prepare(`SELECT DISTINCT step_id FROM knowledge_gaps
   WHERE subject_id=? AND step_id IN (SELECT value FROM json_each(?)) AND status IN ('open','in_progress')`)
   .bind(subjectId, JSON.stringify(relevantIds)).all<{step_id:string}>() : null;
 const [recent, missingSources, citedLessons] = await Promise.all([
  db.prepare(`SELECT reason_refs FROM learning_lessons
    WHERE user_id=? AND subject_id=? AND package_version IN ('2','3')
    ORDER BY (completed_at IS NULL AND slot='primary') DESC,completed_at IS NULL DESC,assigned_date DESC,updated DESC LIMIT 1`)
    .bind(learnerId,subjectId).first<{reason_refs:string}>(),
  missing,
  db.prepare(`SELECT CASE WHEN json_valid(payload) THEN
      CASE WHEN json_type(payload,'$.sources')='array' THEN json_extract(payload,'$.sources') END
    END AS sources FROM learning_lessons
    WHERE user_id=? AND subject_id=? ORDER BY assigned_date DESC,updated DESC,id DESC LIMIT 10`)
    .bind(learnerId,subjectId).all<{sources:string|null}>(),
 ]);
 const reason=(JSON.parse(recent?.reason_refs??'[]') as string[]).find(ref=>Object.hasOwn(reasons,ref)) as ReasonCode|undefined;
 const last=done.at(-1);
 const whyNext=last&&next[0]&&next[0].band>last.band
  ? `Bạn đã qua ${last.title}. Bước tới ${next[0].title} tăng từ mức ${last.band} lên ${next[0].band}.`
  : reason?reasons[reason]:next[0]?'Bước tiếp theo đã có trong sổ.':'';
 const sources = new Map<string,{title:string;url:string}>();
 for (const row of citedLessons.results ?? []) {
  const cited = JSON.parse(row.sources ?? '[]') as ({title?:unknown;url?:unknown}|null)[];
  for (const source of cited) {
   if (typeof source?.title==='string' && typeof source.url==='string' && source.url.startsWith('https://') && !sources.has(source.url))
    sources.set(source.url,{title:source.title,url:source.url});
  }
 }
 return {
  current:current?{stepId:current.id,title:current.title,levelLabel:current.levelLabel,status:current.status}:null,
  done:done.slice(-10).reverse().map(step=>({stepId:step.id,title:step.title,passedVia:step.passedVia,passedAt:step.passedAt})),
  next:next.map(step=>({stepId:step.id,title:step.title,band:step.band})),
  position:{index:current?steps.indexOf(current)+1:done.length,total:steps.length},
  missingSourceStepIds: missingSources?.results?.map(row => row.step_id) ?? [],
  whyNext,sources:[...sources.values()],
 };
}
export type RoadmapProgress=NonNullable<Awaited<ReturnType<typeof readRoadmapProgress>>>;
