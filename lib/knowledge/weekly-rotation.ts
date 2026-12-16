import type { EvidenceDb as Db } from '../evidence/submit.ts';
import { notebookSelectedPublicEditionsSql, publicBundleFamily, publicBundleIds, publicBundleRevision, publicBundles, publicEditionRotationOnly, publicReferenceAllowedSql, publicSelectableBundleIds,
  publicReferenceTopicSql, type PublicBundleId } from './public-bundles.ts';
import { notebookCurrentStoredSourceCountSql } from './service.ts';
import { publicRotationPinnedEditionIds, publicRotationReviews, rotationDiscoveryHosts } from './public-rotation-reviews.ts';

/** Only the existing public reading specialty has exact source→exercise attribution.
 * A generated citation, multi-source lesson, mere completion, pending/disputed grade,
 * obsolete grade or revealed solution cannot prove attributable source use. */
export type EditionEvidenceInput={id:string; topic:string; url:string; title:string; readScope:string; retrievedAt:string};
export const rotationEditionEvidenceSql=(editions:string,cutoff:string,subjectId?:string)=>`WITH editions AS (
    SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.topic') AS topic,
      json_extract(value,'$.url') AS url,json_extract(value,'$.title') AS title,
      json_extract(value,'$.readScope') AS read_scope,json_extract(value,'$.retrievedAt') AS retrieved_at
    FROM json_each(${editions})
  ), actual AS (
    SELECT l.id AS lesson_id, l.subject_id, l.user_id, ga.metadata,l.payload,${publicReferenceTopicSql('subject')} AS topic
    FROM goal_assignments ga
    JOIN learning_lessons l ON l.id=ga.lesson_id AND l.user_id=ga.learner_id AND l.subject_id=ga.subject_id AND l.origin_job_id=ga.job_id
    JOIN subjects subject ON subject.id=l.subject_id AND subject.learner_id=l.user_id
    WHERE subject.status='active' AND ${publicReferenceAllowedSql('subject')}
      AND l.package_version='3' AND l.template='reading' AND l.completed_at IS NOT NULL AND l.completed_at<=${cutoff}
      ${subjectId ? 'AND l.subject_id='+subjectId : ''}
      AND json_array_length(ga.metadata,'$.sourceIds')=1
      AND json_valid(l.payload)
  )
  SELECT DISTINCT l.subject_id, ed.id AS edition_id FROM actual l
  JOIN editions ed ON ed.topic=l.topic
    AND EXISTS(SELECT 1 FROM json_each(l.metadata,'$.sourceIds') selected WHERE selected.value='reviewed-public:'||ed.id)
    AND EXISTS(SELECT 1 FROM json_each(l.payload,'$.sources') citation
      WHERE json_extract(citation.value,'$.url')=ed.url
        AND json_extract(citation.value,'$.title')=ed.title
        AND json_extract(citation.value,'$.readScope')=ed.read_scope
        AND json_type(citation.value,'$.publishedAt')='null'
        AND strftime('%Y-%m-%dT%H:%M:%fZ',json_extract(citation.value,'$.retrievedAt'))=strftime('%Y-%m-%dT%H:%M:%fZ',ed.retrieved_at))
  WHERE EXISTS (
    SELECT 1 FROM notebook_reference_exercise_provenance proof
    JOIN lesson_items item ON item.lesson_id=proof.lesson_id AND item.item_id=proof.item_id AND item.prompt_hash=proof.prompt_hash
      AND item.learner_id=proof.learner_id AND item.subject_id=proof.subject_id AND item.flag IS NULL AND item.origin='plan'
    JOIN attempts a ON a.lesson_id=item.lesson_id AND a.item_id=item.item_id AND a.learner_id=l.user_id AND a.subject_id=l.subject_id
    JOIN submissions submission ON submission.id=a.submission_id AND submission.lesson_id=a.lesson_id AND submission.learner_id=a.learner_id
    JOIN grades g ON g.id=a.current_grade_id AND g.attempt_id=a.id
    WHERE proof.lesson_id=l.lesson_id AND proof.learner_id=l.user_id AND proof.subject_id=l.subject_id AND proof.edition_id=ed.id
      AND submission.status='graded' AND submission.graded_at IS NOT NULL AND submission.graded_at<=${cutoff}
      AND a.status='graded' AND a.context='lesson' AND a.support<>'solution' AND a.created_at<=${cutoff}
      AND (trim(a.answer)<>'' OR json_array_length(CASE WHEN json_valid(a.attachment_ids) THEN a.attachment_ids ELSE '[]' END)>0)
      AND g.superseded_by IS NULL AND g.result IN ('correct','partial','incorrect') AND g.created_at<=${cutoff}
      AND NOT EXISTS(SELECT 1 FROM disputes d WHERE d.attempt_id=a.id AND d.learner_id=a.learner_id
        AND d.status IN ('open','rechecking','needs_human','item_void'))
      AND NOT EXISTS(SELECT 1 FROM attempts newer WHERE newer.lesson_id=a.lesson_id AND newer.item_id=a.item_id AND newer.attempt_no>a.attempt_no)
  )`;
export async function finalizedEditionUses(db:Db, editions:readonly EditionEvidenceInput[], cutoff:string) {
  if(!editions.length)return new Map<string,Set<string>>();
  const {results=[]}=await db.prepare(rotationEditionEvidenceSql('?1','?2')).bind(JSON.stringify(editions),cutoff).all<{subject_id:string;edition_id:string}>();
  const uses=new Map<string,Set<string>>();
  for (const {subject_id,edition_id} of results){
    const used=uses.get(subject_id)??new Set<string>();
    used.add(edition_id);
    uses.set(subject_id,used);
  }
  return uses;
}

export type ActiveRotationSource={id:string; topic:string; url:string; retrievedAt:string; pinned?:boolean};
export type RightsReviewedCandidate=ActiveRotationSource & {
  review:{reviewedAt:string; evidenceUrl:string; publisherHost:string; permission:'link-and-original-summary'; decision:'approved'};
};
const typedTopic=/^[a-z0-9][a-z0-9-]{0,63}$/;
const https=(raw:string)=>{
  try{
    const url=new URL(raw);
    return url.protocol==='https:' && !url.username && !url.password && !url.hash ? url : null;
  }catch{return null;}
};
function isCandidate(row:RightsReviewedCandidate,topic:string,now:number,approvedHosts:ReadonlySet<string>){
  const source=https(row.url);
  const proof=https(row.review.evidenceUrl);
  const retrieved=Date.parse(row.retrievedAt), reviewed=Date.parse(row.review.reviewedAt);
  return row.topic===topic && !row.pinned && Boolean(source && proof && source.hostname===row.review.publisherHost &&
    proof.hostname===row.review.publisherHost && approvedHosts.has(source.hostname))
    && row.review.decision==='approved' && row.review.permission==='link-and-original-summary'
    && Number.isFinite(retrieved) && Number.isFinite(reviewed) && retrieved<=reviewed && reviewed<=now
    && now-retrieved<=365*86400000;
}

// Do not guess whether a different source can replace a notebook's core text.
// The first scheduled lane only renews a strictly newer revision of the same
// reviewed supplemental public edition family.
const isNewerInSameFamily=(next:string,previous:string)=>{
  const family=publicBundleFamily(previous);
  return Boolean(family&&family===publicBundleFamily(next)&&publicBundleRevision(next)>publicBundleRevision(previous));
};

export type RotationDecision={
  current:number; used:number; gate:'blocked'|'empty'|'not-ready'|'ready';
  action:'none'|'review-candidate'|'queue-replacement';
  next?:string; retire?:string;
};

/** Per-notebook deterministic, counts-based preflight. Does not fetch, admit an
 * edition into authoring or schedule a job; the reviewed queue owns that boundary.
 * Only caller-supplied catalog entries with a verified access/reuse review enter
 * the queue. Raw goals, profiles, submissions and model output are not inputs. */
export function planNotebookRotation(input:{allowed:boolean; topic:string|null; active:readonly ActiveRotationSource[];
  otherActive?:number; used:ReadonlySet<string>; candidates:readonly RightsReviewedCandidate[]; approvedHosts:ReadonlySet<string>; now:Date}):RotationDecision {
  const {allowed,topic,used,candidates,approvedHosts,now}=input;
  const active=[...new Map(input.active.map(row=>[row.id,row])).values()];
  const usedActive=active.filter(row=>used.has(row.id));
  const other=input.otherActive??0;
  const counts={current:active.length+other,used:usedActive.length};
  // Keep the existing audited pool/receipt bound, now over the full set.
  // Stored sources do not have validated source-to-exercise proof yet.
  if(!Number.isSafeInteger(other)||other<0||counts.current>8)return {...counts,gate:'blocked',action:'none'};
  if(!allowed||!topic||!typedTopic.test(topic))return {...counts,gate:'blocked',action:'none'};
  if(!counts.current)return {...counts,gate:'empty',action:'none'};
  if(usedActive.length*2<=counts.current)return {...counts,gate:'not-ready',action:'none'};
  const candidatesForTopic=candidates.filter(row=>!active.some(source=>source.id===row.id)
    && isCandidate(row,topic,now.getTime(),approvedHosts))
    .sort((a,b)=>Date.parse(b.retrievedAt)-Date.parse(a.retrievedAt)||a.id.localeCompare(b.id));
  const eligibleVictims=usedActive.filter(row=>!row.pinned)
    .sort((a,b)=>Date.parse(a.retrievedAt)-Date.parse(b.retrievedAt)||a.id.localeCompare(b.id));
  if(!eligibleVictims.length)return {...counts,gate:'ready',action:'none'};
  for(const retire of eligibleVictims) {
    const next=candidatesForTopic.find(row=>isNewerInSameFamily(row.id,retire.id)&&Date.parse(row.retrievedAt)>Date.parse(retire.retrievedAt)
      && !active.some(source=>source.id!==retire.id && source.url===row.url));
    if(next)return {...counts,gate:'ready',action:'queue-replacement',next:next.id,retire:retire.id};
  }
  return {...counts,gate:'ready',action:'review-candidate'};
}


const approvedCandidates = (): RightsReviewedCandidate[] => publicBundleIds.flatMap(id=>{
  if(!Object.hasOwn(publicRotationReviews,id)||!publicEditionRotationOnly(id))return [];
  const {topicKey,source}=publicBundles[id];
  return [{id,topic:topicKey,url:source.url,retrievedAt:source.retrievedAt,review:publicRotationReviews[id]}];
});
const evidenceRows = (ids:readonly PublicBundleId[]) => ids.map(id=>{
  const {topicKey:topic,source}=publicBundles[id];
  return {id,topic,url:source.url,title:source.title,readScope:source.readScope,retrievedAt:source.retrievedAt};
});
// Review-only typed editions; no notebook data is passed to the probe.
export const publicRotationEvidenceCatalog = () => evidenceRows(publicSelectableBundleIds);
const activeRow = ({id,topic,url,retrievedAt}:EditionEvidenceInput):ActiveRotationSource => ({id,topic,url,retrievedAt,pinned:publicRotationPinnedEditionIds.includes(id)});

/** Public discovery boundary. This produces fixed-topic and host inputs for a
 * future reviewed adapter, not queries derived from private profile text.
 * Adapter output must remain a proposal until a new reviewed catalog release. */
export function approvedRotationDiscovery(topic:string|null){
  if(!topic||!typedTopic.test(topic)||!Object.hasOwn(rotationDiscoveryHosts,topic))return null;
  return {topic,hosts:[...rotationDiscoveryHosts[topic]],maxCandidates:3,fetchTimeoutMs:5000,outputs:'proposals-only' as const};
}

type Scope={id:string;learner_id:string;topic:string|null;allowed:number};
export type RotationReadyScope={subjectId:string;learnerId:string;topic:string};
type Change={active:EditionEvidenceInput[]; otherActive:number; next:string; retire:string};
async function applyApprovedRotation(db:Db, book:Scope, change:Change, week:string, lease:string, cutoff:string) {
  const match=approvedCandidates().find(row=>row.id===change.next);
  const policy=approvedRotationDiscovery(book.topic);
  if(!match||!policy||!isCandidate(match,policy.topic,Date.parse(cutoff),new Set(policy.hosts))||!change.active.length||change.active.length>8)
    return false;
  const token=crypto.randomUUID();
  const active=change.active.map(row=>row.id).sort();
  const next=active.filter(id=>id!==change.retire).concat(change.next).sort();
  if(publicRotationPinnedEditionIds.includes(change.retire)||!isNewerInSameFamily(change.next,change.retire))return false;
  await db.batch([
    db.prepare(`WITH current AS (${notebookSelectedPublicEditionsSql('?1','?2','?3')}),
      verified AS (${rotationEditionEvidenceSql('?5','?6','?1')}),
      used AS (SELECT count(*) n FROM verified JOIN current ON current.edition=verified.edition_id),
      extra AS (SELECT ${notebookCurrentStoredSourceCountSql('?1','?2')} n)
      INSERT INTO notebook_public_source_rotations(subject_id,learner_id,week,topic_key,previous_edition,next_edition,active_count,
        completed_count,receipt_token,occurred_at)
      SELECT ?1,?2,?7,?3,?9,?8,json_array_length(?4)+(SELECT n FROM extra),(SELECT n FROM used),?10,?6
      WHERE EXISTS(SELECT 1 FROM subjects subject WHERE subject.id=?1 AND subject.learner_id=?2
        AND subject.status='active' AND subject.source_scope='supplemental' AND ${publicReferenceTopicSql('subject')}=?3 AND ${publicReferenceAllowedSql('subject')})
        AND EXISTS(SELECT 1 FROM knowledge_weekly_runs WHERE week=?7 AND lease=?11 AND status='running')
        AND (SELECT count(*) FROM current)=json_array_length(?4)
        AND NOT EXISTS(SELECT 1 FROM current WHERE edition NOT IN (SELECT value FROM json_each(?4)))
        AND NOT EXISTS(SELECT 1 FROM current WHERE edition=?8)
        AND json_array_length(?4)>0
        AND (SELECT n FROM extra)=?12
        AND json_array_length(?4)+(SELECT n FROM extra) BETWEEN 1 AND 8
        AND (SELECT n FROM used)*2>json_array_length(?4)+(SELECT n FROM extra)
        AND EXISTS(SELECT 1 FROM verified JOIN current ON current.edition=verified.edition_id WHERE edition_id=?9)
      ON CONFLICT(subject_id,week) DO NOTHING`)
      .bind(book.id,book.learner_id,policy.topic,JSON.stringify(active),JSON.stringify(change.active),cutoff,week,change.next,change.retire,token,lease,change.otherActive),
    db.prepare(`INSERT INTO notebook_public_source_pools(subject_id,learner_id,topic_key,editions,updated_at)
      SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM notebook_public_source_rotations WHERE receipt_token=?)
      ON CONFLICT(subject_id) DO UPDATE SET learner_id=excluded.learner_id,topic_key=excluded.topic_key,
        editions=excluded.editions,updated_at=excluded.updated_at`)
      .bind(book.id,book.learner_id,policy.topic,JSON.stringify(next),cutoff,token),
  ]);
  return Boolean(await db.prepare('SELECT 1 FROM notebook_public_source_rotations WHERE receipt_token=?').bind(token).first());
}

export async function evaluateWeeklyRotations(db:Db, input:{books:readonly Scope[]; shared:readonly string[];
  week:string; lease:string; now:Date; permitWrites:boolean; onLookupReady?:(scope:RotationReadyScope)=>void}) {
  const cutoff=input.now.toISOString();
  const rows=evidenceRows(publicSelectableBundleIds);
  const byId=new Map<string,EditionEvidenceInput>(rows.map(row=>[row.id,row]));
  const shared=input.shared.flatMap(id=>byId.get(id)??[]);
  const {results:pools=[]}=await db.prepare(`SELECT subject_id,learner_id,topic_key,editions FROM notebook_public_source_pools`).bind()
    .all<{subject_id:string;learner_id:string;topic_key:string;editions:string}>();
  const byScope=new Map(pools.map(p=>[p.subject_id,p]));
  const uses=await finalizedEditionUses(db,rows,cutoff);
  const candidates=approvedCandidates();
  const measures={checked:0, noActiveSource:0, belowThreshold:0, passedThreshold:0, needsReview:0, reviewedCandidates:0, rotated:0};
  for(const book of input.books) {
    if(!book.allowed||!book.topic||!typedTopic.test(book.topic))continue;
    measures.checked++;
    const snapshot=byScope.get(book.id);
    const active=snapshot?.learner_id===book.learner_id && snapshot.topic_key===book.topic
      ? (JSON.parse(snapshot.editions) as string[]).flatMap(id=>byId.get(id)??[]).filter(row=>row.topic===book.topic)
      : shared.filter(row=>row.topic===book.topic);
    const extra=await db.prepare(`SELECT ${notebookCurrentStoredSourceCountSql('?1','?2')} n
      FROM subjects subject WHERE subject.id=?1 AND subject.learner_id=?2
        AND subject.status='active' AND subject.source_scope='supplemental'
        AND ${publicReferenceTopicSql('subject')}=?3 AND ${publicReferenceAllowedSql('subject')}`)
      .bind(book.id,book.learner_id,book.topic).first<{n:number}>();
    // A changed scope or missing count is never interpreted as zero.
    if(!extra)continue;
    const otherActive=extra.n;
    const policy=approvedRotationDiscovery(book.topic);
    const decision=planNotebookRotation({allowed:true,topic:book.topic,active:active.map(activeRow),used:uses.get(book.id)??new Set(),
      otherActive,candidates,approvedHosts:new Set(policy?.hosts),now:input.now});
    if(decision.gate==='empty')measures.noActiveSource++;
    if(decision.gate==='not-ready')measures.belowThreshold++;
    if(decision.gate==='ready'){
      measures.passedThreshold++;
      input.onLookupReady?.({subjectId:book.id,learnerId:book.learner_id,topic:book.topic});
    }
    if(decision.action==='review-candidate')measures.needsReview++;
    if(!decision.next||!decision.retire)continue;
    measures.reviewedCandidates++;
    if(input.permitWrites)await applyApprovedRotation(db,book,{active,otherActive,next:decision.next,retire:decision.retire},
      input.week,input.lease,cutoff);
  }
  // Recover the receipt of a transaction that made it to D1 before a worker
  // stopped or a response was lost. A retry never reports a second rotation.
  const stored=await db.prepare('SELECT count(*) AS rotated FROM notebook_public_source_rotations WHERE week=?')
    .bind(input.week).first<{rotated:number}>();
  return {...measures,...stored,writesEnabled:input.permitWrites};
}
