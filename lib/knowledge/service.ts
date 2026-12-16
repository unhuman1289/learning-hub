import { normalizeNotebookSourceScope } from '../subjects/source-scope-store.ts';
import { jobSubjectScopeSql, sourceScopeUnchangedSql } from '../ai-jobs/source-authority.ts';
import { sha256Hex } from '../hash.ts';
import { ApiError } from '../api-error.ts';
import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { parse, requirePublicText, sourceInput, sourceSchema, text, validateSource } from './policy.ts';
import { terms } from './terms.ts';
import { lessonSource } from '../contracts/lesson-items.ts';
import { bundleForPrincipal, bundlePrincipal, isPublicReferenceId, publicBundleAllowedSql, publicBundleQueryMatches, publicBundleTopicSql, publicBundles,
  publicReferenceAllowedSql, publicReferenceMatches, publicReferenceNote, publicReferenceRowsSql, publicReferenceSource, publicReferenceTopicSql, publicReferenceTopics,
  notebookSelectedPublicEditionsSql, publicSharedBundleIds, selectedPublicEditionsSql, type PublicBundleId } from './public-bundles.ts';

export type KnowledgePrincipal = { clientId: string };
type Version = { seq: number; id: string; status: string; parent_seq: number | null; created_by: string; created_at: string; check_report: string|null };
const lineageSql = (versionFilter:string) => `WITH RECURSIVE lineage(seq) AS (
  SELECT seq FROM knowledge_versions WHERE ${versionFilter}
  UNION ALL SELECT v.parent_seq FROM knowledge_versions v JOIN lineage l ON l.seq=v.seq WHERE v.parent_seq IS NOT NULL
)`;
const lineage = lineageSql('seq=?');
const visibleSource = `s.added_seq IN (SELECT seq FROM lineage)
  AND NOT EXISTS (SELECT 1 FROM knowledge_changes c JOIN lineage v ON v.seq=c.version_seq
    WHERE c.action IN ('deprecate','update_source') AND c.target_id=s.id)`;
const visibleNote = (note:string) => `${note}.added_seq IN (SELECT seq FROM lineage)
  AND (${note}.removed_seq IS NULL OR ${note}.removed_seq NOT IN (SELECT seq FROM lineage))`;
const visibleLink = (link:string) => `${link}.added_seq IN (SELECT seq FROM lineage)
  AND (${link}.removed_seq IS NULL OR ${link}.removed_seq NOT IN (SELECT seq FROM lineage))`;
// A notebook link cannot grant topic-wide access. Explicit topic-only links are shared with normal notebooks.
const allowedBundleLink = (subject:string, source:string) =>
  `(${source}.created_by NOT LIKE 'reviewed-public:%' OR ${publicBundleAllowedSql(subject)})`;
// Keep legacy direct and topic links intact. A managed link has no legacy
// target and is associated only through the fixed server catalog.
const topicMatch = (subject:string, link:string, source?:string) =>
  `(${link}.topic_key=${subject}.topic_key${source ?
    ` OR (${link}.topic_key IS NULL AND (${publicBundleTopicSql(source)})=${subject}.topic_key)` : ''})`;
export const notebookLink = (subject:string, link:string, source?:string, prechecked=false) => `(${link}.subject_id=${subject}.id OR
  (${link}.subject_id IS NULL AND ${subject}.sensitivity='normal' AND ${topicMatch(subject,link,source)}
   ${source && !prechecked ? "AND "+allowedBundleLink(subject,source) : ""}))`;

// A roadmap excerpt may replace knowledge.notes without replacing the reading list.
// Check both dependencies within the same call reservation or result claim.
// A default public reference passes on its own rules in the stored CTE; a
// CTE keeps this guard no deeper than before (D1 caps expression depth at 100).
export const jobKnowledgeAllowedSql = `NOT EXISTS(
  ${lineageSql("status='active'")}, dependencies(source_id,note_id,reading) AS (
    SELECT json_extract(value,'$.sourceId'),json_extract(value,'$.id'),0
    FROM json_each(ai_jobs.context_snapshot,'$.knowledge.notes')
    UNION ALL
    SELECT json_extract(value,'$.id'),NULL,1
    FROM json_each(ai_jobs.context_snapshot,'$.languagePlan.readingSources')
  ), public_refs(note_id,source_id,topic_key,edition) AS (${publicReferenceRowsSql}),
  stored(source_id,note_id,reading) AS (
    SELECT * FROM dependencies d WHERE NOT EXISTS(
      SELECT 1 FROM subjects subject JOIN public_refs r ON r.source_id=d.source_id AND (d.reading=1 OR r.note_id=d.note_id)
      WHERE subject.id=coalesce(ai_jobs.subject_id,
        CASE WHEN ai_jobs.kind='plan' AND json_array_length(ai_jobs.context_snapshot,'$.subjects')=1
             THEN json_extract(ai_jobs.context_snapshot,'$.subjects[0].subjectId') END)
        AND subject.learner_id=ai_jobs.learner_id AND r.topic_key=${publicReferenceTopicSql('subject')} AND ${publicReferenceAllowedSql('subject')}
        AND r.edition IN (SELECT edition FROM (${notebookSelectedPublicEditionsSql('subject.id','subject.learner_id','r.topic_key')}))
        AND NOT (ai_jobs.kind='plan' AND json_extract(ai_jobs.context_snapshot,'$.subjects[0].sourceScope') IS 'notebook')
        AND (d.reading=0 OR subject.id=json_extract(ai_jobs.context_snapshot,'$.languagePlan.subjectId')))
  )
  SELECT 1 FROM stored d
  WHERE NOT EXISTS(
    SELECT 1 FROM subjects subject
    JOIN knowledge_sources s ON s.id=d.source_id AND ${allowedBundleLink('subject','s')}
    JOIN knowledge_notes n ON n.source_id=s.id AND (d.reading=1 OR n.id=d.note_id)
    WHERE subject.id=coalesce(ai_jobs.subject_id,
      CASE WHEN ai_jobs.kind='plan' AND json_array_length(ai_jobs.context_snapshot,'$.subjects')=1
           THEN json_extract(ai_jobs.context_snapshot,'$.subjects[0].subjectId') END)
      AND subject.learner_id=ai_jobs.learner_id AND ${visibleNote('n')} AND ${visibleSource}
      AND (d.reading=0 OR (subject.id=json_extract(ai_jobs.context_snapshot,'$.languagePlan.subjectId')
        AND s.read_scope IN ('full','partial')))
      AND EXISTS(SELECT 1 FROM knowledge_links l WHERE l.note_id=n.id AND ${visibleLink('l')} AND CASE WHEN json_extract(ai_jobs.context_snapshot,'$.subjects[0].sourceScope')='notebook'
        AND ai_jobs.kind='plan' THEN l.subject_id=subject.id ELSE ${notebookLink('subject','l','s',true)} END)
  ))`;

export const planSourcesAllowedSql = `${sourceScopeUnchangedSql}
  AND (json_extract(ai_jobs.context_snapshot,'$.subjects[0].sourceScope') IS NOT 'notebook' OR EXISTS(
    SELECT 1 FROM knowledge_versions WHERE status='active'
      AND seq=json_extract(ai_jobs.context_snapshot,'$.knowledge.versionSeq')))
  AND (${jobKnowledgeAllowedSql})`;

export class JobKnowledgeChanged extends ApiError {
  constructor() {super(409,'Nguồn của công việc đã thay đổi. Đọc lại trạng thái công việc.');}
}

export async function assertJobKnowledgeScope(db:Db, job:{id:string;context_snapshot:string|null}) {
  if(!job.context_snapshot) return;
  const context = JSON.parse(job.context_snapshot);
  const plan = context?.contract==='plan-context/1';
  if (!plan && !context?.knowledge?.notes && !context?.languagePlan?.readingSources) return;
  const allowed = () => db.prepare(`SELECT 1 FROM ai_jobs WHERE id=? AND context_snapshot=? AND ${plan ? planSourcesAllowedSql : jobKnowledgeAllowedSql}`)
    .bind(job.id,job.context_snapshot).first();
  if (await allowed()) return;
  if (plan) {
    const {results = []} = await db.prepare(`SELECT s.id,s.learner_id,s.revision,s.opening_brief,s.goal,s.instructions,
      s.source_scope,s.source_scope_review_pending FROM ai_jobs JOIN subjects s ON ${jobSubjectScopeSql('ai_jobs','s')}
      WHERE ai_jobs.id=? AND s.source_scope_review_pending=1`)
      .bind(job.id).all<Parameters<typeof normalizeNotebookSourceScope>[2] & {learner_id:string}>();
    for (const row of results) await normalizeNotebookSourceScope(db,row.learner_id,row);
    if (results.length && await allowed()) return;
  }
  throw new JobKnowledgeChanged();
}

const version = (db: Db, id: string) => db.prepare('SELECT * FROM knowledge_versions WHERE id=?').bind(id).first<Version>();
const active = (db: Db) => db.prepare("SELECT * FROM knowledge_versions WHERE status='active'").bind().first<Version>();
const conflict = (message: string) => new ApiError(409, message);

async function expire(db: Db) {
  await db.prepare("UPDATE knowledge_versions SET status='failed', check_report=? WHERE status='staged' AND created_at<=?")
    .bind('{"reason":"expired"}', new Date(Date.now()-6*3600000).toISOString()).run();
}

export async function stage(db: Db, principal: KnowledgePrincipal, reason: unknown) {
  const message = parse(text(300), reason);
  requirePublicText([message]);
  await expire(db);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.prepare(`INSERT OR IGNORE INTO knowledge_versions(id,status,parent_seq,created_by,reason,created_at)
    VALUES(?,'staged',(SELECT seq FROM knowledge_versions WHERE status='active'),?,?,?)`)
    .bind(id, principal.clientId, message, now).run();
  return db.prepare("SELECT * FROM knowledge_versions WHERE status='staged' AND created_by=?")
    .bind(principal.clientId).first<Version>();
}

async function ownedStage(db: Db, principal: KnowledgePrincipal, id: string) {
  await expire(db);
  const v = await version(db, id);
  if (!v || v.created_by !== principal.clientId || v.status !== 'staged')
    throw conflict('Bản nháp đã đóng hoặc không thuộc kết nối này.');
  return v;
}

async function replay(db: Db, principal: KnowledgePrincipal, key: string, value: unknown) {
  const hash = await sha256Hex(JSON.stringify(value));
  const row = await db.prepare('SELECT target_id,request_hash FROM knowledge_changes WHERE client_id=? AND client_change_id=?')
    .bind(principal.clientId, key).first<{target_id: string; request_hash: string}>();
  if (row && row.request_hash !== hash) throw conflict('Mã thay đổi đã được dùng cho dữ liệu khác.');
  return { hash, target: row?.target_id };
}

export async function scoreNotes(db: Db, query: string, subjectId: string|null, seq: number, k: number, topicKey?:string, learnerId?:string, storedBundles = true) {
  const keys = terms(query, 32);
  const focus = learnerId && storedBundles ? publicBundleQueryMatches(query) : [];
  if (!keys.length && !focus.length) return [];
  // Bound the term index lookup before applying the source-specific scoring rules.
  const lookupTerms = [...new Set([...keys, ...focus.map(match => match.anchor)])];
  const { results = [] } = await db.prepare(`${lineage}
    SELECT n.id,n.heading,n.body,s.id AS sourceId,s.url,s.title,s.publisher,s.published_at,s.read_scope,
      sum(t.weight) AS score
    FROM knowledge_terms t JOIN knowledge_notes n ON n.id=t.note_id JOIN knowledge_sources s ON s.id=n.source_id
    ${learnerId ? 'JOIN subjects subject ON subject.id=? AND subject.learner_id=?' : ''}
    WHERE ${visibleSource} AND ${visibleNote('n')}
      AND t.term IN (SELECT value FROM json_each(?))
      AND ((s.created_by NOT LIKE 'reviewed-public:%' AND t.term IN (SELECT value FROM json_each(?)))
        OR EXISTS(SELECT 1 FROM json_each(?) focus WHERE json_extract(focus.value,'$.principal')=s.created_by
          AND json_extract(focus.value,'$.heading')=n.heading AND json_extract(focus.value,'$.anchor')=t.term))
      AND EXISTS(SELECT 1 FROM knowledge_links l WHERE l.note_id=n.id AND ${visibleLink('l')} AND ${learnerId ? notebookLink('subject','l','s') : '(l.subject_id=? OR l.topic_key=coalesce(?,(SELECT topic_key FROM subjects WHERE id=?)))'})
    GROUP BY n.id ORDER BY score DESC,s.retrieved_at DESC,n.id LIMIT ?`)
    .bind(seq, ...(learnerId ? [subjectId,learnerId] : []), JSON.stringify(lookupTerms), JSON.stringify(keys), JSON.stringify(focus),
      ...(learnerId ? [] : [subjectId,topicKey??null,subjectId]), Math.max(1,Math.min(20,k))).all<{
      id: string; heading: string; body: string; sourceId: string; url: string; title: string;
      publisher: string; published_at: string | null; read_scope: string; score: number;
    }>();
  return results;
}

/** Reference ids (reviewed-public:<edition>) whose edition the lookup may select
 * now: the weekly job's validated adoption, or the built-in edition. */
export async function selectedPublicEditions(db: Db) {
  const {results=[]} = await db.prepare(`SELECT edition FROM (${selectedPublicEditionsSql}) ORDER BY edition`).bind().all<{edition:string}>();
  return new Set(results.map(row=>bundlePrincipal(row.edition as PublicBundleId)));
}

export async function selectedNotebookPublicEditions(db:Db, subjectId:string, learnerId:string, topic:string) {
  const {results=[]}=await db.prepare(`WITH scope AS (SELECT ? AS subject_id,? AS learner_id,? AS topic)
    SELECT edition FROM scope JOIN (${notebookSelectedPublicEditionsSql('?1','?2','?3')}) ORDER BY edition`)
    .bind(subjectId,learnerId,topic).all<{edition:string}>();
  return new Set(results.map(row=>bundlePrincipal(row.edition as PublicBundleId)));
}

/** Topic of a notebook that may read the default public references right now. */
export async function publicReferenceTopic(db: Db, subjectId: string, learnerId: string) {
  const row = await db.prepare(`SELECT ${publicReferenceTopicSql('subject')} AS topic_key FROM subjects subject
    WHERE subject.id=? AND subject.learner_id=? AND ${publicReferenceAllowedSql('subject')}`)
    .bind(subjectId,learnerId).first<{topic_key:string|null}>();
  return row?.topic_key && publicReferenceTopics.includes(row.topic_key) ? row.topic_key : null;
}

/** Stored notes keep their ranking; reviewed public references only fill free
 * slots. Matching is in-process and needs no stored copy or Knowledge version. */
export async function scoreReferences(db: Db, query: string, subjectId: string, seq: number|null, k: number, learnerId: string, topic?: string|null) {
  const limit = Math.max(1,Math.min(20,k));
  const stored = seq===null ? [] : await scoreNotes(db,query,subjectId,seq,limit,undefined,learnerId,false);
  if (stored.length>=limit || !publicBundleQueryMatches(query).length) return stored;
  const referenceTopic = topic===undefined ? await publicReferenceTopic(db,subjectId,learnerId) : topic;
  if (!referenceTopic) return stored;
  const seen = new Set(stored.map(note=>note.url+'\n'+note.heading));
  const selected = await selectedNotebookPublicEditions(db,subjectId,learnerId,referenceTopic);
  return [...stored,...publicReferenceMatches(query,referenceTopic)
    .filter(note=>selected.has(note.sourceId) && !seen.has(note.url+'\n'+note.heading))].slice(0,limit);
}

export async function contextExcerpt(db: Db, {subjectId, learnerId, query, maxBytes = 4096, forStepIds, missingForStepIds}: {subjectId: string;learnerId?:string; query: string; maxBytes?: number;forStepIds?:string[];missingForStepIds?:string[]}) {
  const current = await active(db);
  const notes = learnerId ? await scoreReferences(db,query,subjectId,current?.seq ?? null,6,learnerId)
    : current ? await scoreNotes(db,query,subjectId,current.seq,6) : [];
  if (!current && !notes.length) return missingForStepIds?.length ? {versionSeq:null,notes:[],forStepIds,missingForStepIds} : undefined;
  const excerpt = { versionSeq: current?.seq ?? null, notes: [] as typeof notes, ...(forStepIds?.length?{forStepIds}:{}), ...(missingForStepIds?.length?{missingForStepIds}:{}) };
  for (const note of notes) {
    const next = { ...excerpt, notes: [...excerpt.notes, note] };
    if (new TextEncoder().encode(JSON.stringify(next)).length <= Math.min(maxBytes,4096)) excerpt.notes.push(note);
  }
  return excerpt.notes.length||excerpt.missingForStepIds?.length ? excerpt : undefined;
}

// One ranked note for every owned source. A seventh row signals that the
// complete set cannot be represented, even if some sources have no term match.
export async function ownedExcerpt(db: Db, subjectId: string, learnerId: string, query: string, version?: number | null) {
  if (version===null) return {status:'missing'} as const;
  const versionFilter = version===undefined ? "status='active'" : 'seq=?';
  const {results = []} = await db.prepare(`${lineageSql(versionFilter)}, ranked AS (
    SELECT n.id,n.heading,n.body,s.id AS sourceId,s.url,s.title,s.publisher,s.published_at,s.read_scope,
      (SELECT coalesce(sum(t.weight),0) FROM knowledge_terms t WHERE t.note_id=n.id
        AND t.term IN (SELECT value FROM json_each(?))) AS score,
      (SELECT max(seq) FROM lineage) AS versionSeq
    FROM subjects subject JOIN knowledge_links l ON l.subject_id=subject.id
    JOIN knowledge_notes n ON n.id=l.note_id JOIN knowledge_sources s ON s.id=n.source_id
    WHERE subject.id=? AND subject.learner_id=?
      AND ${visibleLink('l')} AND ${visibleNote('n')} AND ${visibleSource}
  ), chosen AS (
    SELECT *,row_number() OVER (PARTITION BY sourceId ORDER BY score DESC,id) AS position FROM ranked
  ) SELECT id,heading,body,sourceId,url,title,publisher,published_at,read_scope,score,versionSeq
    FROM chosen WHERE position=1 ORDER BY sourceId LIMIT 7`)
    .bind(...(version===undefined ? [] : [version]),JSON.stringify(terms(query,32)),subjectId,learnerId)
    .all<NonNullable<Awaited<ReturnType<typeof contextExcerpt>>>['notes'][number] & {versionSeq:number}>();
  if (!results.length) return {status:'missing'} as const;
  if (results.length>6) return {status:'limit'} as const;
  const versionSeq = results[0].versionSeq;
  const bytes = (value:unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const notes = results.map(({id,heading,sourceId,url,title,publisher,published_at,read_scope,score})=>({
    id,heading,body:'',sourceId,url,title,publisher,published_at,read_scope,score,
  }));
  const bodies = results.map(row=>Array.from(row.body.trim()));
  const minimum = bodies.map(body=>Math.min(80,body.length));
  notes.forEach((note,index)=>{ note.body=bodies[index].slice(0,minimum[index]).join('').trimEnd(); });
  const spare = 4096-bytes({versionSeq,notes});
  if (spare<0 || notes.some(note=>!note.body)) return {status:'limit'} as const;
  const share = Math.floor(spare/notes.length);
  notes.forEach((note,index)=>{
    const budget = bytes(note)+share;
    const body = bodies[index];
    let low = minimum[index], high = body.length;
    while (low<high) {
      const middle = Math.ceil((low+high)/2);
      note.body = body.slice(0,middle).join('').trimEnd();
      if (bytes(note)<=budget) low=middle;
      else high=middle-1;
    }
    note.body = body.slice(0,low).join('').trimEnd();
  });
  return {status:'ready',excerpt:{versionSeq,notes}} as const;
}

// A reference source is opened only for the notebook it was matched for, while
// that notebook still allows supplements and the owner has not stopped them.
async function readReferenceSources(db:Db, notes:readonly {id:string;sourceId:string}[], subjectId:string) {
  const wanted = notes.flatMap(note=>{
    const entry = isPublicReferenceId(note.sourceId) ? publicReferenceNote(note.id) : undefined;
    return entry && entry.note.sourceId===note.sourceId ? [entry] : [];
  });
  if (!wanted.length) return [];
  const row = await db.prepare(`SELECT subject.learner_id,${publicReferenceTopicSql('subject')} AS topic_key FROM subjects subject WHERE subject.id=? AND ${publicReferenceAllowedSql('subject')}`)
    .bind(subjectId).first<{topic_key:string|null;learner_id:string}>();
  const selected = row?.topic_key ? await selectedNotebookPublicEditions(db,subjectId,row.learner_id,row.topic_key) : new Set<string>();
  const ids = new Set(wanted.filter(entry=>entry.topicKey===row?.topic_key && selected.has(entry.note.sourceId)).map(entry=>entry.note.sourceId));
  return [...ids].flatMap(id=>{
    const source = publicReferenceSource(id);
    return source ? [{id:source.id,url:source.url,title:source.title,readScope:source.readScope,retrievedAt:source.retrievedAt,publishedAt:source.publishedAt}] : [];
  });
}

export async function readExcerptSources(db:Db, excerpt:{versionSeq:number|null;notes:readonly {id:string;sourceId:string}[]}, currentGoalSubject?: string, owned = false, requireActive = true) {
  if (!excerpt.notes.length) return [];
  const references = currentGoalSubject && !owned ? await readReferenceSources(db,excerpt.notes,currentGoalSubject) : [];
  const stored = excerpt.versionSeq ? await readStoredExcerptSources(db,{versionSeq:excerpt.versionSeq,notes:excerpt.notes},currentGoalSubject,owned,requireActive) : [];
  return [...stored,...references].flatMap(({id,...source})=>{
    const time = new Date(source.retrievedAt);
    if (!Number.isFinite(time.getTime())) return [];
    const normalized = lessonSource.safeParse({...source,retrievedAt:time.toISOString()});
    return normalized.success ? [{id,...normalized.data}] : [];
  }).sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0);
}

async function readStoredExcerptSources(db:Db, excerpt:{versionSeq:number;notes:readonly {id:string;sourceId:string}[]}, currentGoalSubject: string|undefined, owned: boolean, requireActive: boolean) {
  const {results=[]} = await db.prepare(`${lineage}
    SELECT s.id,s.url,s.title,s.read_scope AS readScope,s.retrieved_at AS retrievedAt,s.published_at AS publishedAt
    FROM knowledge_sources s WHERE ${visibleSource} AND s.read_scope IN ('full','partial'${currentGoalSubject ? ",'abstract'" : ""})
    ${currentGoalSubject ? `${requireActive ? "AND EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='active')" : ''}
      AND EXISTS(SELECT 1 FROM knowledge_notes n JOIN knowledge_links l ON l.note_id=n.id
        JOIN subjects subject ON subject.id=? WHERE n.source_id=s.id AND n.id IN (SELECT value FROM json_each(?))
        AND ${owned ? 'l.subject_id=subject.id' : notebookLink('subject','l','s')}
        AND ${visibleNote('n')} AND ${visibleLink('l')})` : "AND s.created_by NOT LIKE 'reviewed-public:%'"}
    AND s.id IN (SELECT value FROM json_each(?)) ORDER BY s.id`)
    .bind(excerpt.versionSeq,...(currentGoalSubject ? [...(requireActive ? [excerpt.versionSeq] : []),currentGoalSubject,JSON.stringify(excerpt.notes.map(note=>note.id))] : []),
      JSON.stringify([...new Set(excerpt.notes.map(note=>note.sourceId))])).all<{
      id:string;url:string;title:string;readScope:string;retrievedAt:string;publishedAt:string|null;
    }>();
  return results;
}

export async function bindLessonSources(
  db:Db,
  excerpt:Parameters<typeof readExcerptSources>[1] | undefined,
  subjectId:string,
  cited:readonly Omit<Awaited<ReturnType<typeof readExcerptSources>>[number],'id'>[],
  owned = false,
  sourceIds?: readonly string[],
) {
  const candidates = excerpt ? await readExcerptSources(db,excerpt,subjectId,owned) : [];
  const sources = new Map<string,typeof cited[number]>();
  const unmatched: {index:number;source:typeof cited[number]}[] = [];
  for (const [index, source] of cited.entries()) {
    // Older writers can bind only when their URL (or, if absent from the
    // excerpt, title) identifies a single row. Never guess among versions.
    const urlMatches = sourceIds ? [] : candidates.filter(candidate => candidate.url === source.url);
    const matches = sourceIds
      ? candidates.filter(candidate => candidate.id === sourceIds[index] && candidate.url === source.url
        && candidate.title === source.title && candidate.readScope === source.readScope)
      : urlMatches.length ? urlMatches : candidates.filter(candidate => candidate.title === source.title);
    if (matches.length !== 1) {
      unmatched.push({index,source});
      continue;
    }
    const {id,title,url,readScope,retrievedAt,publishedAt} = matches[0];
    sources.set(id,{title,url,readScope,retrievedAt,publishedAt});
  }
  return {sources:[...sources.values()],unmatched};
}

export async function upsertSource(db: Db, principal: KnowledgePrincipal, input: unknown) {
  const data = parse(sourceInput,input);
  const checked = await replay(db,principal,data.clientChangeId,data);
  if (checked.target) return { sourceId: checked.target, replayed: true };
  const v = await ownedStage(db,principal,data.versionId);
  const source = data.source;
  requirePublicText([source.url,source.title,source.publisher,source.issuer,source.versionLabel,source.evidenceNote,
    ...data.notes.flatMap(note => [note.heading,note.body,note.quote]),...data.links.map(link=>link.skillKey)]);
  const subjects = [...new Set(data.links.flatMap(link=>link.subjectId?[link.subjectId]:[]))];
  const topics = [...new Set(data.links.flatMap(link=>link.topicKey?[link.topicKey]:[]))];
  const bundleId = bundleForPrincipal(principal.clientId);
  const {results: matching=[]} = bundleId ? {} : await db.prepare(`SELECT id,sensitivity,title,legacy_track,topic_key FROM subjects WHERE status<>'archived'
   AND (id IN (SELECT value FROM json_each(?)) OR topic_key IN (SELECT value FROM json_each(?)) OR topic_key IN
    (SELECT topic_key FROM subjects WHERE id IN (SELECT value FROM json_each(?))))`)
   .bind(JSON.stringify(subjects),JSON.stringify(topics),JSON.stringify(subjects)).all<{id:string;topic_key:string|null;sensitivity:string;title:string;legacy_track:string|null}>();
  if (bundleId) {
    const bundle = publicBundles[bundleId];
    if (subjects.length || data.links.length !== 1 || data.links[0].topicKey !== bundle.topicKey || data.links[0].skillKey ||
      JSON.stringify(source) !== JSON.stringify(parse(sourceSchema,bundle.source)) || JSON.stringify(data.notes) !== JSON.stringify(bundle.notes) || data.gapIds?.length)
      throw new ApiError(422,'Dữ liệu không khớp gói nguồn đã duyệt.');
  } else if (subjects.some(id=>!matching.some(row=>row.id===id))||topics.some(topic=>!matching.some(row=>row.topic_key===topic))||
     data.links.some(link=>link.subjectId&&link.topicKey&&!matching.some(row=>row.id===link.subjectId&&row.topic_key===link.topicKey))) {
    throw new ApiError(422,'Sổ hoặc chủ đề không hợp lệ.');
  }
  validateSource(source, !bundleId && matching.some(row=>row.sensitivity==='clinical' || /\b(?:MTB|Cardio|PGx|Onco)\b/i.test(row.legacy_track ?? row.title)));
  const now = new Date().toISOString(), sourceId = crypto.randomUUID(), change = crypto.randomUUID();
  const gate = 'EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)';
  const statements = [
    db.prepare(`INSERT OR IGNORE INTO knowledge_changes
      SELECT ?,?,'add_source',?,'',?,?,?,?
      WHERE EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='staged')
        AND (SELECT count(*) FROM knowledge_sources WHERE added_seq=?)<20
        AND (SELECT count(*) FROM knowledge_notes WHERE added_seq=?)+?<=120`)
      .bind(change,v.seq,sourceId,principal.clientId,data.clientChangeId,checked.hash,now,v.seq,v.seq,v.seq,data.notes.length),
    db.prepare(`INSERT INTO knowledge_sources
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,? WHERE ${gate}`)
      .bind(sourceId,source.url,source.title,source.publisher,source.issuer??null,source.sourceType,
        source.publishedAt??null,source.versionLabel??null,source.retrievedAt,source.readScope,
        source.jurisdiction??null,source.appliesInGermany??null,source.language,source.evidenceNote??null,v.seq,principal.clientId,change),
  ];
  const notes = data.notes.map(note=>({...note,id:crypto.randomUUID()}));
  statements.push(
    db.prepare(`INSERT INTO knowledge_notes SELECT json_extract(value,'$.id'),?,json_extract(value,'$.heading'),
      json_extract(value,'$.body'),json_extract(value,'$.quote'),?,NULL FROM json_each(?) WHERE ${gate}`)
      .bind(sourceId,v.seq,JSON.stringify(notes),change),
    db.prepare(`INSERT INTO knowledge_links SELECT json_extract(n.value,'$.id'),json_extract(l.value,'$.subjectId'),
      json_extract(l.value,'$.skillKey'),?,NULL,${bundleId ? 'NULL' : "coalesce(json_extract(l.value,'$.topicKey'),(SELECT topic_key FROM subjects WHERE id=json_extract(l.value,'$.subjectId')))"} FROM json_each(?) n CROSS JOIN json_each(?) l WHERE ${gate}`)
      .bind(v.seq,JSON.stringify(notes),JSON.stringify(data.links),change),
    db.prepare(`INSERT INTO knowledge_terms SELECT json_extract(n.value,'$.id'),t.value,
      CASE WHEN t.value IN (SELECT value FROM json_each(json_extract(n.value,'$.heading'))) THEN 3 ELSE 1 END
      FROM json_each(?) n CROSS JOIN json_each(json_extract(n.value,'$.terms')) t WHERE ${gate}`)
      .bind(JSON.stringify(notes.map(n=>({id:n.id,heading:terms(n.heading),terms:terms(n.heading+' '+n.body)}))),change),
  );
  await db.batch(statements);
  const saved = await replay(db,principal,data.clientChangeId,data);
  if (!saved.target) throw conflict('Bản nháp đã đổi hoặc đã đạt giới hạn nguồn hay ghi chú.');
  return {sourceId:saved.target,replayed:saved.target!==sourceId};
}

export async function addProbe(db:Db, principal:KnowledgePrincipal, input:{versionId:string;subjectId?:string;topicKey?:string;query:string;expectSourceId:string;gapId?:string;topK?:number;clientChangeId:string}) {
  const query = parse(text(300),input.query);
  requirePublicText([query]);
  if (input.topK !== undefined && (!Number.isInteger(input.topK) || input.topK<1 || input.topK>20))
    throw new ApiError(422,'topK phải từ 1 đến 20.');
  const checked=await replay(db,principal,input.clientChangeId,input);
  if (checked.target) return {id:checked.target};
  const v=await ownedStage(db,principal,input.versionId);
  const target=input.subjectId??(await db.prepare("SELECT id FROM subjects WHERE topic_key=? AND status<>'archived' ORDER BY id LIMIT 1").bind(input.topicKey??null).first<{id:string}>())?.id;
  if(!target)throw new ApiError(422,'Không tìm thấy sổ hoặc chủ đề.');
  const topic=input.topicKey??(await db.prepare('SELECT topic_key FROM subjects WHERE id=?').bind(target).first<{topic_key:string|null}>())?.topic_key??null;
  if(input.topicKey&&!(await db.prepare('SELECT 1 FROM subjects WHERE id=? AND topic_key=?').bind(target,topic).first()))
    throw new ApiError(422,'Sổ và chủ đề không khớp.');
  const id=crypto.randomUUID(), change=crypto.randomUUID();
  await db.batch([
    db.prepare(`${lineage} INSERT OR IGNORE INTO knowledge_changes
      SELECT ?,?,'add_probe',?,'',?,?,?,? WHERE EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='staged')
      AND (SELECT count(*) FROM knowledge_probes WHERE added_seq=?)<30
      AND EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.id=? AND ${visibleSource})
      AND EXISTS(SELECT 1 FROM subjects WHERE id=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM knowledge_gaps WHERE id=? AND (subject_id=? OR topic_key=?)))`)
      .bind(v.seq,change,v.seq,id,principal.clientId,input.clientChangeId,checked.hash,new Date().toISOString(),v.seq,v.seq,input.expectSourceId,target,input.gapId??null,input.gapId??null,target,topic),
    db.prepare("INSERT INTO knowledge_probes SELECT ?,?,?,?,?,?,?,?,NULL,? WHERE EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)")
      .bind(id,target,query,input.expectSourceId,input.gapId??null,input.topK??5,principal.clientId,v.seq,topic,change),
  ]);
  const saved=await replay(db,principal,input.clientChangeId,input);
  if (!saved.target) throw conflict('Bản nháp, nguồn hoặc sổ không hợp lệ, hoặc đã đủ probe.');
  return {id:saved.target};
}

export async function activate(db:Db, principal:KnowledgePrincipal, id:string) {
  const v=await ownedStage(db,principal,id);
  const snapshot=await db.prepare("SELECT count(*) AS n FROM knowledge_changes WHERE version_seq=?").bind(v.seq).first<{n:number}>();
  const {results:probes=[]}=await db.prepare(`${lineage}
    SELECT p.id,p.subject_id,p.query,p.expect_source_id,p.top_k,s.learner_id
    FROM knowledge_probes p LEFT JOIN subjects s ON s.id=p.subject_id
    WHERE p.added_seq IN (SELECT seq FROM lineage)`)
    .bind(v.seq).all<{id:string;subject_id:string;query:string;expect_source_id:string;top_k:number;learner_id:string|null}>();
  const {results:replacements=[]}=await db.prepare(`${lineage} SELECT c.target_id AS sourceId,
    json_extract(c.reason,'$.supersededBy') AS replacement FROM knowledge_changes c
    WHERE c.action='deprecate' AND c.version_seq IN (SELECT seq FROM lineage) ORDER BY c.version_seq`)
    .bind(v.seq).all<{sourceId:string;replacement:string}>();
  const successors=new Map(replacements.map(row=>[row.sourceId,row.replacement]));
  const failed: string[]=[];
  for (const probe of probes) {
    const matches=probe.learner_id
      ? await scoreNotes(db,probe.query,probe.subject_id,v.seq,probe.top_k,undefined,probe.learner_id)
      : [];
    let expected=probe.expect_source_id;
    const seen=new Set<string>();
    while (successors.has(expected) && !seen.has(expected)) {
      seen.add(expected);
      expected=successors.get(expected)!;
    }
    if (!matches.some(row=>row.sourceId===expected)) failed.push(probe.id);
  }
  const bundleId=bundleForPrincipal(principal.clientId);
  if(bundleId) {
    const bundle=publicBundles[bundleId];
    // This probe uses only the new, fixed public corpus. A later owner withdrawal
    // must not invalidate an unrelated global activation or open their notebook.
    const expected=await db.prepare(`SELECT s.id FROM knowledge_sources s
      JOIN knowledge_notes n ON n.source_id=s.id JOIN knowledge_links l ON l.note_id=n.id
      JOIN knowledge_terms t ON t.note_id=n.id
      WHERE s.created_by=? AND s.added_seq=? AND s.url=? AND s.read_scope='full'
        AND l.subject_id IS NULL AND l.topic_key IS NULL AND l.added_seq=?
        AND t.term IN (SELECT value FROM json_each(?)) GROUP BY s.id
      HAVING count(DISTINCT t.term)=?`)
      .bind(principal.clientId,v.seq,bundle.source.url,v.seq,
        JSON.stringify(terms(bundle.probe,32)),terms(bundle.probe,32).length).first();
    if(!expected) failed.push('reviewed-public-bundle');
  }
  const checked=probes.length+Number(!!bundleId);
  const ok=checked>0&&!failed.length;
  const report={checked,failed};
  const now=new Date().toISOString();
  const stamp=crypto.randomUUID();
  const activation=db.prepare(`INSERT INTO knowledge_changes
    SELECT ?,?,'activate',?,?,? ,?,?,? WHERE EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='staged')
    AND (SELECT seq FROM knowledge_versions WHERE status='active') IS ?
    AND (SELECT count(*) FROM knowledge_changes WHERE version_seq=?)=?`)
    .bind(stamp,v.seq,id,JSON.stringify(report),principal.clientId,stamp,'',now,v.seq,v.parent_seq,v.seq,snapshot?.n??0);
  await db.batch([activation,db.prepare(`UPDATE knowledge_versions SET status=?,check_report=?,activated_at=?
    WHERE seq=? AND EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)`)
    .bind(ok?'active':'failed',JSON.stringify(report),ok?now:null,v.seq,stamp)]);
  const updated=await version(db,id);
  if (updated?.status==='staged') throw conflict('Bản đang dùng hoặc bản nháp vừa đổi. Kiểm tra lại.');
  return {seq:v.seq,status:updated?.status,report};
}

export async function rollback(db:Db, principal:KnowledgePrincipal, toSeq:number, reason:unknown) {
  const message=parse(text(300),reason);
  requirePublicText([message]);
  const before=await active(db);
  const stamp=crypto.randomUUID();
  try {
    await db.batch([
      db.prepare(`INSERT INTO knowledge_changes
        SELECT ?,?,'rollback',?,?,?,?,?,? WHERE (SELECT seq FROM knowledge_versions WHERE status='active')=?
        AND EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status IN ('superseded','rolled_back'))`)
        .bind(stamp,toSeq,String(toSeq),message,principal.clientId,stamp,'',new Date().toISOString(),before?.seq??null,toSeq),
      db.prepare("UPDATE knowledge_versions SET status='active' WHERE seq=? AND EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)").bind(toSeq,stamp),
      db.prepare(`${lineage} UPDATE knowledge_gaps SET status='open',resolved_seq=NULL,resolution_note=NULL,resolved_at=NULL
        WHERE status='resolved' AND resolved_seq NOT IN (SELECT seq FROM lineage)
        AND EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)`).bind(toSeq,stamp),
    ]);
  } catch(error) {
    if(error instanceof Error && error.message.includes('owner-approval-required-for-reviewed-public-source'))
      throw conflict('Cần chủ Learn xác nhận lại từng gói nguồn công khai trước khi dùng lại.');
    throw error;
  }
  if (!(await db.prepare("SELECT id FROM knowledge_changes WHERE id=?").bind(stamp).first()))
    throw conflict('Bản khôi phục chưa từng kích hoạt hoặc bản đang dùng vừa đổi.');
  return {seq:toSeq};
}

export async function history(db: Db, limit = 50) {
  const size = Math.max(1, Math.min(100, Math.trunc(limit)));
  const [versions, changes] = await Promise.all([
    db.prepare('SELECT seq,id,status,parent_seq,reason,check_report,created_at,activated_at FROM knowledge_versions ORDER BY seq DESC LIMIT ?').bind(size).all(),
    db.prepare(`SELECT c.version_seq,c.action,c.target_id,c.reason,c.client_change_id,c.created_at,s.url,s.version_label
      FROM knowledge_changes c LEFT JOIN knowledge_sources s ON s.id=c.target_id ORDER BY c.created_at DESC,c.rowid DESC LIMIT ?`).bind(size).all(),
  ]);
  return {versions:versions.results??[],changes:changes.results??[]};
}

export async function inventory(db:Db) {
  const current=await active(db);
  const [subjects,sources,gaps]=await Promise.all([
    db.prepare(`SELECT id,title,topic_key AS topicKey,sensitivity,level,substr(goal,1,300) AS goal,substr(curriculum,1,150) AS curriculum,
      coalesce(knowledge_freshness_days,CASE
        WHEN lower(title) LIKE '%cardio%' THEN 180 WHEN sensitivity='clinical' THEN 90
        WHEN lower(title) LIKE '%deutsch%' OR legacy_track='Deutsch' THEN 365 ELSE 30 END) AS freshnessDays
      FROM subjects WHERE status<>'archived' ORDER BY title`).bind().all<{id:string;goal:string;curriculum:string;title:string;level:string}>(),
    current?db.prepare(`${lineage}
      SELECT s.id,s.url,s.title,s.publisher,s.source_type,s.version_label,s.retrieved_at,s.read_scope,s.published_at,
       (SELECT count(*) FROM knowledge_notes n WHERE n.source_id=s.id) AS noteCount,
       (SELECT json_group_array(DISTINCT l.subject_id) FROM knowledge_links l JOIN knowledge_notes n ON n.id=l.note_id WHERE n.source_id=s.id) AS subjectIds
      FROM knowledge_sources s WHERE ${visibleSource} ORDER BY s.retrieved_at DESC LIMIT 200`).bind(current.seq).all():null,
    db.prepare("SELECT count(*) AS n FROM knowledge_gaps WHERE status IN ('open','in_progress')").bind().first<{n:number}>(),
  ]);
  const {results:topics=[]}=await db.prepare(`SELECT s.topic_key AS topicKey,count(*) AS notebooks
    FROM subjects s WHERE s.topic_key IS NOT NULL AND s.status<>'archived' GROUP BY s.topic_key`).bind().all<{topicKey:string;notebooks:number}>();
  const {results:upcoming=[]}=await db.prepare(`WITH ranked AS (
    SELECT s.topic_key AS topicKey,r.title,row_number() OVER(PARTITION BY r.subject_id ORDER BY
      CASE WHEN r.status IN ('open','practising') THEN 0 ELSE 1 END,r.ord) AS rank
    FROM roadmap_steps r JOIN subjects s ON s.id=r.subject_id AND s.learner_id=r.learner_id
    WHERE s.status='active' AND s.topic_key IS NOT NULL AND r.status IN ('planned','open','practising'))
    SELECT DISTINCT topicKey,title FROM ranked WHERE rank<=4 ORDER BY topicKey,title`).bind().all<{topicKey:string;title:string}>();
  const {results:pending=[]}=await db.prepare(`SELECT topic_key AS topicKey,count(*) AS n FROM knowledge_gaps
    WHERE priority='high' AND status='open' AND created_at<? GROUP BY topic_key`).bind(new Date(Date.now()-48*3600000).toISOString()).all();
  return {activeSeq:current?.seq??null,topics:topics.map(topic=>({...topic,upcoming:upcoming.filter(step=>step.topicKey===topic.topicKey).map(step=>publicSummary(step.title)).filter(Boolean).slice(0,12)})),highGapsOver48h:pending,subjects:(subjects.results??[]).map(row=>({
    ...row, goal:publicSummary(row.goal),curriculum:publicSummary(row.curriculum),
    title:publicSummary(row.title),level:publicSummary(row.level),
  })),sources:sources?.results??[],openGaps:gaps?.n??0};
}

function publicSummary(value:string) {
  try { requirePublicText([value]); return value; } catch { return ''; }
}

export async function listGaps(db:Db,status='open',limit=10) {
  if (!['open','in_progress','resolved','wont_fix'].includes(status)) throw new ApiError(422,'Trạng thái câu hỏi không hợp lệ.');
  return (await db.prepare(`SELECT id,subject_id,topic_key,step_id,question,why_missing,origin,priority,status,seen_count,resolved_seq,resolution_note,created_at,resolved_at
    FROM knowledge_gaps WHERE status=? ORDER BY priority='high' DESC,created_at,id LIMIT ?`)
    .bind(status,Math.max(1,Math.min(30,Math.trunc(limit)))).all()).results??[];
}

export async function search(db:Db, principal:KnowledgePrincipal, input:{query:string;subjectId?:string;topicKey?:string;versionId?:string;k?:number}) {
  const query=parse(text(300),input.query);
  requirePublicText([query]);
  const selected=input.versionId?await version(db,input.versionId):await active(db);
  if (input.versionId && (!selected || selected.created_by!==principal.clientId || selected.status!=='staged' ||
      Date.parse(selected.created_at)<=Date.now()-6*3600000)) throw conflict('Bản nháp không còn mở.');
  return selected?scoreNotes(db,query,input.subjectId??null,selected.seq,input.k??5,input.topicKey):[];
}

export async function deprecateSource(db:Db,principal:KnowledgePrincipal,input:{versionId:string;sourceId:string;supersededBy:string;reason:string;clientChangeId:string}) {
  const reason=parse(text(300),input.reason);
  requirePublicText([reason]);
  if(input.sourceId===input.supersededBy)throw new ApiError(422,'Chọn một nguồn thay thế khác.');
  const checked=await replay(db,principal,input.clientChangeId,input);
  if(checked.target)return {sourceId:checked.target,replayed:true};
  const v=await ownedStage(db,principal,input.versionId);
  const change=crypto.randomUUID(), stamp=new Date().toISOString();
  await db.batch([db.prepare(`${lineage} INSERT OR IGNORE INTO knowledge_changes
    SELECT ?,?,'deprecate',?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='staged')
    AND (SELECT count(*) FROM knowledge_sources s WHERE s.id IN (?,?) AND ${visibleSource})=2
    AND NOT EXISTS(
      SELECT 1 FROM knowledge_links old_link JOIN knowledge_notes old_note ON old_note.id=old_link.note_id
      LEFT JOIN subjects old_subject ON old_subject.id=old_link.subject_id
      WHERE old_note.source_id=? AND ${visibleNote('old_note')} AND ${visibleLink('old_link')}
      AND NOT EXISTS(
        SELECT 1 FROM knowledge_links new_link JOIN knowledge_notes new_note ON new_note.id=new_link.note_id
        WHERE new_note.source_id=? AND ${visibleNote('new_note')} AND ${visibleLink('new_link')}
        AND ((old_link.subject_id IS NOT NULL AND ${notebookLink('old_subject','new_link')})
          OR (old_link.subject_id IS NULL AND new_link.subject_id IS NULL AND new_link.topic_key=old_link.topic_key))
      )
    )`)
    .bind(v.seq,change,v.seq,input.sourceId,JSON.stringify({reason,supersededBy:input.supersededBy}),
      principal.clientId,input.clientChangeId,checked.hash,stamp,v.seq,input.sourceId,input.supersededBy,input.sourceId,input.supersededBy)]);
  const saved=await replay(db,principal,input.clientChangeId,input);
  if(!saved.target)throw conflict('Nguồn thay thế phải dùng được trong các sổ có nguồn cũ.');
  return {sourceId:saved.target,replayed:false};
}

type GapInput = {subjectId:string;question:string;why:string;origin:'plan'|'assess'|'request'|'admin';notebookOnly?:boolean;jobId?:string;stepId?:string;priority:'normal'|'high'};

async function prepareGap(db:Db,input:GapInput,applyToken?:string, sourceHold=false) {
  const question=parse(text(300),input.question),why=parse(text(300),input.why);
  requirePublicText([question,why]);
  const normalized=terms(question,100).join(' ');
  if(!normalized)throw new ApiError(422,'Câu hỏi kiến thức còn thiếu nội dung.');
  const subject=await db.prepare('SELECT topic_key FROM subjects WHERE id=?').bind(input.subjectId).first<{topic_key:string|null}>();
  if(input.stepId&&!(await db.prepare('SELECT 1 FROM roadmap_steps WHERE id=? AND subject_id=?')
    .bind(input.stepId,input.subjectId).first())) throw new ApiError(422,'Bước học ngoài sổ.');
  const topic=subject?.topic_key??null;
  const hash=await sha256Hex((input.notebookOnly ? input.subjectId : topic??input.subjectId)+'\n'+normalized);
  const statement=db.prepare(`INSERT INTO knowledge_gaps
    (id,subject_id,question,why_missing,origin,job_id,priority,status,dedupe_hash,created_at,topic_key,step_id)
    SELECT ?,?,?,?,?,?,?,'open',?,?,?,? WHERE (? IS NULL OR EXISTS(SELECT 1 FROM ai_jobs WHERE id=? AND ${sourceHold ? "status='cancelled' AND lease_token_sha256=?" : 'apply_token=?'}))
    ON CONFLICT(dedupe_hash) DO UPDATE SET
    seen_count=knowledge_gaps.seen_count+1,priority=CASE WHEN excluded.priority='high' THEN 'high' ELSE knowledge_gaps.priority END`)
    .bind(crypto.randomUUID(),input.subjectId,question,why,input.origin,input.jobId??null,input.priority,hash,new Date().toISOString(),topic,input.stepId??null,applyToken??null,input.jobId??null,applyToken??null);
  return {statement,hash};
}

export async function recordGap(db:Db,input:GapInput) {
  const {statement,hash}=await prepareGap(db,input);
  await db.batch([statement]);
  return db.prepare('SELECT id,status,seen_count FROM knowledge_gaps WHERE dedupe_hash=?').bind(hash).first();
}

export async function jobGapStatements(db:Db, job:{id:string;subject_id:string|null;kind:string;purpose:string}, gaps:Omit<GapInput,'subjectId'|'origin'|'jobId'>[], token:string, sourceHold=false) {
  if (!job.subject_id) return [];
  const statements = [];
  const seen = new Set<string>();
  for (const gap of gaps) {
    try {
      const {statement,hash} = await prepareGap(db,{...gap,subjectId:job.subject_id,jobId:job.id,
        origin:job.kind==='assess'?'assess':job.purpose==='request'?'request':'plan'},token,sourceHold);
      if (!seen.has(hash)) statements.push(statement);
      seen.add(hash);
    } catch(error) {
      if (!(error instanceof ApiError) || error.status!==422) throw error;
    }
  }
  return statements;
}

export async function resolveGap(db:Db,principal:KnowledgePrincipal,input:{gapId:string;status:'resolved'|'wont_fix';versionSeq?:number;note:string;clientChangeId:string}) {
  const note=parse(text(300),input.note);
  requirePublicText([note]);
  const checked=await replay(db,principal,input.clientChangeId,input);
  if(checked.target)return {id:checked.target,replayed:true};
  const current=await active(db);
  if(!current || (input.status==='resolved' && current.seq!==input.versionSeq))
    throw conflict('Chọn phiên bản đang dùng để đóng câu hỏi.');
  if(input.status==='resolved'&&!(await db.prepare(`${lineage}
    SELECT id FROM knowledge_probes WHERE gap_id=? AND added_seq IN (SELECT seq FROM lineage) LIMIT 1`)
    .bind(current.seq,input.gapId).first()))throw new ApiError(422,'Cần câu kiểm tra đạt cho câu hỏi này.');
  const id=crypto.randomUUID(),stamp=new Date().toISOString();
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO knowledge_changes
      SELECT ?,?,'resolve_gap',?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM knowledge_versions WHERE seq=? AND status='active')
      AND EXISTS(SELECT 1 FROM knowledge_gaps WHERE id=? AND status IN ('open','in_progress'))`)
      .bind(id,current.seq,input.gapId,note,principal.clientId,input.clientChangeId,checked.hash,stamp,current.seq,input.gapId),
    db.prepare(`UPDATE knowledge_gaps SET status=?,resolved_seq=?,resolution_note=?,resolved_at=?
      WHERE id=? AND EXISTS(SELECT 1 FROM knowledge_changes WHERE id=?)`)
      .bind(input.status,input.status==='resolved'?current.seq:null,note,stamp,input.gapId,id),
  ]);
  const saved=await replay(db,principal,input.clientChangeId,input);
  if(!saved.target)throw conflict('Câu hỏi hoặc bản đang dùng vừa đổi.');
  return {id:saved.target,replayed:false};
}


const publicBundlesRetryLimit=5;

/** Idempotent publication of a fixed, already reviewed source, after an explicit
 * owner-only action. No notebook data enters the bundle or its audit. */
export async function publishPublicBundle(db:Db,id:PublicBundleId,actorId:string) {
  if(!publicSharedBundleIds.includes(id))throw new ApiError(422,'Gói này chỉ dành cho quy trình thay nguồn riêng từng sổ.');
  const bundle=publicBundles[id], principal={clientId:bundlePrincipal(id)};
  const found=async()=>await db.prepare(`${lineageSql("status='active'")} SELECT s.id,s.added_seq AS seq
    FROM knowledge_sources s WHERE s.created_by=? AND s.url=? AND ${visibleSource}`)
    .bind(principal.clientId,bundle.source.url).first<{id:string;seq:number}>();
  const reason=`Gói nguồn công khai ${id} · quản trị ${actorId}`;
  // Close only this pack's draft if its exact parent is no longer active.
  // Leave the stale rows for audit; a fresh draft gets a fresh idempotency key.
  const closeStale=async()=>await db.prepare(`UPDATE knowledge_versions SET status='failed',
    check_report='{"reason":"parent-changed"}' WHERE status='staged' AND created_by=?
    AND parent_seq IS NOT (SELECT seq FROM knowledge_versions WHERE status='active')`)
    .bind(principal.clientId).run();
  await expire(db);
  for(let attempt=0;attempt<publicBundlesRetryLimit;attempt++){
    const current=await found();
    if(current)return {status:'already-active' as const,seq:current.seq};
    await closeStale();
    await db.prepare(`${lineageSql("status='active'")}
      INSERT OR IGNORE INTO knowledge_versions(id,status,parent_seq,created_by,reason,created_at)
      SELECT ?,'staged',(SELECT seq FROM knowledge_versions WHERE status='active'),?,?,?
      WHERE NOT EXISTS(SELECT 1 FROM knowledge_sources s WHERE s.created_by=? AND s.url=? AND ${visibleSource})`)
      .bind(crypto.randomUUID(),principal.clientId,reason,new Date().toISOString(),principal.clientId,bundle.source.url).run();
    const draft=await db.prepare("SELECT * FROM knowledge_versions WHERE status='staged' AND created_by=?")
      .bind(principal.clientId).first<Version>();
    if(!draft) {
      const complete=await found();
      if(complete)return {status:'already-active' as const,seq:complete.seq};
      throw conflict('Chưa tạo được bản nguồn.');
    }
    try {
      await upsertSource(db,principal,{versionId:draft.id,clientChangeId:'public-bundle-'+draft.id,
        source:bundle.source,notes:bundle.notes,links:[{topicKey:bundle.topicKey}]});
      return await activate(db,principal,draft.id);
    } catch(error) {
      const complete=await found();
      if(complete)return {status:'already-active' as const,seq:complete.seq};
      if(!(error instanceof ApiError)||error.status!==409)throw error;
      const [live, held]=await Promise.all([active(db),version(db,draft.id)]);
      const alreadyClosed=held?.status==='failed' && held.check_report==='{"reason":"parent-changed"}';
      if(!alreadyClosed && ((live?.seq??null)===draft.parent_seq || held?.status!=='staged'))throw error;
      await closeStale();
    }
  }
  throw conflict('Phiên bản tri thức vừa thay đổi nhiều lần. Thử lại.');
}

export type NotebookKnowledgeCoverage = 'owned-source' | 'shared-topic-linked' | 'public-reference-default' | 'public-sources-paused' | 'public-sources-off' | 'needs-owned-source' | 'needs-topic' | 'needs-public-source';
function sourceExists(scope:string) {
  return `EXISTS(SELECT 1 FROM knowledge_links l JOIN knowledge_notes n ON n.id=l.note_id
    JOIN knowledge_sources s ON s.id=n.source_id
    WHERE ${scope} AND s.read_scope IN ('full','partial') AND ${visibleLink('l')} AND ${visibleNote('n')} AND ${visibleSource})`;
}
const coverageSql = `CASE
  WHEN ${sourceExists('l.subject_id=subject.id')} THEN 'owned-source'
  WHEN subject.sensitivity IS NOT 'normal' OR subject.source_scope='notebook' OR subject.source_scope_review_pending=1 THEN 'needs-owned-source'
  WHEN ${sourceExists("l.subject_id IS NULL AND l.topic_key=subject.topic_key AND s.created_by NOT LIKE 'reviewed-public:%'")} THEN 'shared-topic-linked'
  WHEN EXISTS(SELECT 1 FROM (${notebookSelectedPublicEditionsSql('subject.id','subject.learner_id',publicReferenceTopicSql('subject'))})) THEN CASE
    WHEN EXISTS(SELECT 1 FROM reviewed_public_source_grants WHERE learner_id=subject.learner_id AND approved=0) THEN 'public-sources-off'
    WHEN EXISTS(SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1) THEN 'public-sources-paused'
    ELSE 'public-reference-default' END
  WHEN subject.topic_key IS NULL OR subject.topic_key LIKE 'custom:%' THEN 'needs-topic'
  ELSE 'needs-public-source' END`;
// For the activity sheet: no titles, source text, identifiers, or cross-profile status.
export async function notebookKnowledgeCoverage(db:Db,learnerId:string,subjectId:string) {
  const row=await db.prepare(`${lineageSql("status='active'")}
    SELECT ${coverageSql} AS status FROM subjects subject WHERE subject.id=? AND subject.learner_id=? AND subject.status='active'
      AND EXISTS(SELECT 1 FROM user u WHERE u.id=subject.learner_id AND u.status='active')`)
    .bind(subjectId,learnerId).first<{status:NotebookKnowledgeCoverage}>();
  return row?.status??null;
}
/** All stored sources presently attached/visible to this exact notebook,
 * counted without loading titles, notes, terms or identifiers into the caller.
 * A stored source that duplicates a catalogue citation is counted separately
 * rather than risking a false majority without exact cross-lane attribution. */
export const notebookCurrentStoredSourceCountSql=(book:string,learner:string)=>`(
  ${lineageSql("status='active'")}
  SELECT count(DISTINCT s.id) FROM subjects subject
  JOIN knowledge_links l ON l.subject_id=subject.id OR l.subject_id IS NULL
  JOIN knowledge_notes n ON n.id=l.note_id JOIN knowledge_sources s ON s.id=n.source_id
  WHERE subject.id=${book} AND subject.learner_id=${learner}
    AND ${notebookLink('subject','l','s')} AND ${visibleLink('l')} AND ${visibleNote('n')} AND ${visibleSource}
)`;
/** The internal all-scope denominator: every active, non-Explore notebook of an
 * active profile, strict and sensitive ones included. Shared by the admin
 * overview and the weekly maintenance so their counts cannot drift. */
export const coverageNotebooksSql = `FROM subjects subject JOIN user u ON u.id=subject.learner_id
  WHERE subject.status='active' AND subject.system_kind IS NOT 'explore' AND u.status='active'`;
// Admin-only overview. It does not go through the external aggregate reader.
export async function countNotebookKnowledgeCoverage(db:Db) {
  const {results=[]}=await db.prepare(`${lineageSql("status='active'")}
    SELECT ${coverageSql} AS status,count(*) AS books ${coverageNotebooksSql} GROUP BY 1`).all<{status:NotebookKnowledgeCoverage;books:number}>();
  return results;
}
