import { normalizeSearchText, terms } from './terms.ts';
import { publicBundles } from './public-bundle-catalog.ts';
import { publicRotationReviews } from './public-rotation-reviews.ts';

export { publicBundles };
export type PublicBundleId = keyof typeof publicBundles;
export const publicBundleIds = Object.keys(publicBundles) as [PublicBundleId, ...PublicBundleId[]];

/* Editions. A bundle id is `<family>-r<revision>`: the reference ids
 * (reviewed-public:<id>[:n<i>]) name one exact reviewed revision. A family's
 * first revision in this catalog is built in; a later revision is served only
 * after the weekly job records it in public_reference_editions (migration 0057).
 * That row is a pointer, never a copy: the text stays in the catalog above. */
const edition = /^([a-z0-9]+(?:-[a-z0-9]+)*)-r([1-9][0-9]{0,3})$/;
export const publicBundleFamily = (id: string) => edition.exec(id)?.[1] ?? null;
export const publicBundleRevision = (id: string) => Number(edition.exec(id)?.[2] ?? 0);
export const publicEditionRotationOnly = (id:PublicBundleId) => {
  const bundle=publicBundles[id];
  return 'rotationOnly' in bundle && bundle.rotationOnly===true;
};
export const publicSharedBundleIds = publicBundleIds.filter(id=>!publicEditionRotationOnly(id));
export const publicSelectableBundleIds = publicBundleIds.filter(id=>!publicEditionRotationOnly(id)||Object.hasOwn(publicRotationReviews,id));
export const publicBundleFamilies = [...new Set(publicSharedBundleIds.map(id => publicBundleFamily(id)!))];
export const builtInPublicBundle = (family: string) => publicSharedBundleIds
  .filter(id => publicBundleFamily(id) === family)
  .sort((a, b) => publicBundleRevision(a) - publicBundleRevision(b))[0];
if (publicBundleIds.some(id => !publicBundleFamily(id))) throw new Error('Reviewed bundle ids need a -r<revision> suffix.');

/** The exact typed revision a weekly adoption must carry; also the lookup's check. */
export function publicEditionRevision(id: PublicBundleId) {
  const {topicKey, source} = publicBundles[id];
  return {family:publicBundleFamily(id)!, editionId:id as string, revision:publicBundleRevision(id), topicKey:topicKey as string,
    sourceUrl:source.url as string, retrievedAt:source.retrievedAt as string, versionLabel:source.versionLabel as string};
}
export const bundlePrincipal = (id: PublicBundleId) => 'reviewed-public:' + id;
export const bundleForPrincipal = (id: string) => publicBundleIds.find(key => bundlePrincipal(key)===id);

/** Stored copies published before the default reference lane keep their
 * original explicit-grant view; they are only re-validated for queued jobs. */
export const publicBundleAllowedSql = (s: string) => `EXISTS(SELECT 1 FROM reviewed_public_source_subjects WHERE id=${s}.id)`;

/** Both link targets are NULL on disk: Workers predating this catalog cannot
 * discover managed sources through any ordinary notebook or topic link. */
export const publicBundleTopicSql = (source:string) => `CASE ${source}.created_by ${publicBundleIds.map(id=>
  `WHEN '${bundlePrincipal(id)}' THEN '${publicBundles[id].topicKey}'`).join(' ')} END`;

// Only verified focus aliases from the fixed source/summary qualify. Latin
// aliases match whole words/phrases; Chinese aliases require a reviewed
// multi-character sequence and can occur inside unsegmented Han text.
function searchable(value:string) {
  return normalizeSearchText(value).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
}
function matchesFocus(query:string,phrase:string) {
  const alias=searchable(phrase);
  if(/^\p{Script=Han}{2,}$/u.test(alias))return query.includes(alias);
  const fragments=alias.match(/\p{Script=Han}{2,}|[^\p{Script=Han}]+/gu)??[];
  if(fragments.length===2 && /^[a-z0-9]+$/u.test(fragments[0]) && /^\p{Script=Han}{2,}$/u.test(fragments[1]))
    return query.split(' ').some(word=>word.startsWith(alias)); // HSK一级 in a longer Chinese sentence.
  return Boolean(alias) && (' '+query+' ').includes(' '+alias+' ');
}

export function publicBundleQueryMatches(value:string) {
  const query=searchable(value);
  return publicBundleIds.flatMap(id=>publicBundles[id].focus.flatMap(({anchor,phrases},index)=>{
    const note=publicBundles[id].notes[index];
    return note && phrases.some(phrase=>matchesFocus(query,phrase)) ?
      [{principal:bundlePrincipal(id), heading:note.heading, anchor, index}] : [];
  }));
}

/* Default reference lane (owner decision 10/12/2026). The fixed catalog above is
 * read in-process: nothing is fetched, written, linked to a notebook or shared
 * between profiles. A reference never carries or authorizes learner data; each
 * job keeps its own existing AI authorization. Ids are stable per revision. */
export const publicReferenceId = (id: PublicBundleId) => bundlePrincipal(id);
export const publicReferenceNoteId = (id: PublicBundleId, index: number) => `${bundlePrincipal(id)}:n${index}`;
export const isPublicReferenceId = (value: string) => value.startsWith('reviewed-public:');

type ReferenceNote = {
  id:string; heading:string; body:string; sourceId:string; url:string; title:string; publisher:string;
  published_at:null; read_scope:'full'; score:number;
};
const referenceNotes = publicBundleIds.flatMap(id=>publicBundles[id].notes.map((note,index)=>({
  bundleId:id, topicKey:publicBundles[id].topicKey as string, index,
  note:{id:publicReferenceNoteId(id,index), heading:note.heading, body:note.body, sourceId:publicReferenceId(id),
    url:publicBundles[id].source.url, title:publicBundles[id].source.title, publisher:publicBundles[id].source.publisher,
    published_at:null, read_scope:'full' as const},
})));

export const publicReferenceTopics = [...new Set(publicBundleIds.map(id=>publicBundles[id].topicKey as string))];

export function publicReferenceNote(noteId: string) {
  return referenceNotes.find(entry=>entry.note.id===noteId);
}

export function publicReferenceSource(sourceId: string) {
  const id = publicBundleIds.find(key=>publicReferenceId(key)===sourceId);
  if (!id) return undefined;
  const {url,title,readScope,retrievedAt} = publicBundles[id].source;
  return {id:sourceId, topicKey:publicBundles[id].topicKey as string, url, title, readScope, retrievedAt, publishedAt:null};
}

/** Score exactly as the stored lane did: only the reviewed anchor term counts. */
export function publicReferenceMatches(query: string, topicKey: string): ReferenceNote[] {
  return publicBundleQueryMatches(query).flatMap(match=>{
    const entry = referenceNotes.find(row=>bundlePrincipal(row.bundleId)===match.principal && row.index===match.index);
    if (!entry || entry.topicKey!==topicKey) return [];
    const score = terms(entry.note.heading).includes(match.anchor) ? 3
      : terms(entry.note.heading+' '+entry.note.body).includes(match.anchor) ? 1 : 0;
    return score ? [{...entry.note, score}] : [];
  }).sort((a,b)=>b.score-a.score || a.id.localeCompare(b.id));
}

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const editionRows = publicSharedBundleIds.map(id => {
  const row = publicEditionRevision(id);
  return `(${[row.editionId,row.family].map(quote).join(',')},${row.revision},${[row.topicKey,row.sourceUrl,row.retrievedAt,row.versionLabel].map(quote).join(',')},${Number(builtInPublicBundle(row.family)===id)})`;
}).join(',');
/** Editions a lookup may select now (columns: edition, topic_key). A family with
 * an adopted row uses that row only if it names an edition of this catalog with
 * the same typed revision; a row this release cannot validate selects nothing
 * for its family (fail closed). A family never adopted uses its built-in edition.
 * Used only in FROM clauses, so guards do not grow deeper (D1 caps depth at 100). */
export const selectedPublicEditionsSql = `SELECT catalog.column1 AS edition,catalog.column4 AS topic_key FROM (VALUES ${editionRows}) catalog
  WHERE CASE WHEN EXISTS(SELECT 1 FROM public_reference_editions adopted WHERE adopted.family=catalog.column2)
    THEN EXISTS(SELECT 1 FROM public_reference_editions adopted WHERE adopted.family=catalog.column2 AND adopted.edition_id=catalog.column1
      AND adopted.revision=catalog.column3 AND adopted.topic_key=catalog.column4 AND adopted.source_url=catalog.column5
      AND adopted.retrieved_at=catalog.column6 AND adopted.version_label=catalog.column7)
    ELSE catalog.column8=1 END`;
/** Selection for one current owner/structured topic. A reviewed rotation
 * never updates the shared edition table. Unknown or removed edition IDs fail
 * closed instead of being served on downgrade. The old shared pool is used
 * only when there is no scoped snapshot. */
export const notebookSelectedPublicEditionsSql = (scope:string,learner:string,topic:string) => {
  const snapshot = `SELECT p.editions FROM notebook_public_source_pools p
    WHERE p.subject_id=${scope} AND p.learner_id=${learner} AND p.topic_key=${topic}`;
  return `SELECT global.edition,global.topic_key FROM (${selectedPublicEditionsSql}) global
    WHERE global.topic_key=${topic} AND NOT EXISTS(${snapshot})
    UNION ALL SELECT catalog.column1,catalog.column2
    FROM json_each(coalesce((${snapshot}),'[]')) item
    JOIN (VALUES ${publicSelectableBundleIds.map(id=>`(${quote(id)},${quote(publicBundles[id].topicKey)})`).join(',')}) catalog
      ON catalog.column1=item.value AND catalog.column2=${topic}`;
};

/** No static source metadata here selects a live edition by itself. */
export const publicReferenceRowsSql = `SELECT note.column1,note.column2,note.column3,note.column4 FROM (VALUES ${referenceNotes.map(entry=>
  `(${quote(entry.note.id)},${quote(entry.note.sourceId)},${quote(entry.topicKey)},${quote(entry.bundleId)})`).join(',')}) note`;

/** The notebook's recorded topic, or for a language notebook without one (Goal
 * notebooks keep a skill framework), its structured target language. Free text
 * such as titles or goals is never used to pick a topic. */
export const publicReferenceTopicSql = (subject: string) => `coalesce(${subject}.topic_key,
  CASE WHEN ${subject}.learning_purpose='language' THEN CASE
    WHEN lower(${subject}.target_language)='de' OR lower(${subject}.target_language) LIKE 'de-%' THEN 'de-cefr'
    WHEN lower(${subject}.target_language)='en' OR lower(${subject}.target_language) LIKE 'en-%' THEN 'en-cefr'
    WHEN lower(${subject}.target_language)='zh' OR lower(${subject}.target_language) LIKE 'zh-%' THEN 'zh-hsk' END END)`;

/** Use of a public reference depends on the notebook's source policy and the
 * owner's stop controls only. Age, role and guardian links are not consulted:
 * references add public text, not learner data, and grant nothing else. */
// D1 caps expression depth at 100. Like the stored lane's view, the policy sits
// in a FROM subquery so it does not deepen the claim and lease guards.
export const publicReferenceAllowedSql = (subject: string) => `EXISTS(SELECT 1 FROM (SELECT ref_subject.id
  FROM subjects ref_subject JOIN user ref_user ON ref_user.id=ref_subject.learner_id AND ref_user.status='active'
  WHERE ref_subject.source_scope IS NOT 'notebook' AND ref_subject.source_scope_review_pending=0
    AND ref_subject.status IN ('active','setup') AND ref_subject.sensitivity='normal' AND ref_subject.system_kind IS NOT 'explore'
    AND NOT EXISTS(SELECT 1 FROM reviewed_public_source_grants ref_off WHERE ref_off.learner_id=ref_subject.learner_id AND ref_off.approved=0)
    AND NOT EXISTS(SELECT 1 FROM reviewed_public_source_control ref_stop WHERE ref_stop.id=1 AND ref_stop.paused=1)
  ) ref_allowed WHERE ref_allowed.id=${subject}.id)`;
