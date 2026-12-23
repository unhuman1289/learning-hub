import type {EvidenceDb} from '../evidence/submit.ts';
import {sha256Hex} from '../hash.ts';

export type ScopedRetirementDb=Pick<EvidenceDb,'prepare'>;
export type ScopedRetirementRow={hash:string;lesson_id:string;object_key:string;object_version:string;byte_sha256:string;bytes:number;
  goal?:number;long?:number;evidence_hash?:string;last_accepted_at:string;prepared_at?:string;dispatched_at?:string|null;removed_at?:string|null};
export type ScopedRetirementProof=Readonly<{exactStoreVerified:boolean;effectiveWriterExclusive:boolean;custodyCopiesAbsent:boolean;historyRestoreVerified:boolean}>;

const elapsed=168*60*60*1000;
const canonical=(column:string)=>`strftime('%Y-%m-%dT%H:%M:%fZ',${column},'+0 seconds') IS ${column} AND ${column} IS NOT NULL`;
const eligibility=`
  SELECT v.hash,v.lesson_id,v.object_key,v.object_version,v.byte_sha256,v.bytes,
    EXISTS(SELECT 1 FROM goal_assignments g WHERE g.lesson_id=v.lesson_id) AS goal,
    EXISTS(SELECT 1 FROM listening_original_voices o WHERE o.hash=v.hash) AS long,
    (SELECT max(s.created_at) FROM submissions s WHERE s.lesson_id=v.lesson_id) AS last_accepted_at
  FROM scoped_audio_versions v JOIN scoped_audio_write_claims c
    ON c.hash=v.hash AND c.lesson_id=v.lesson_id AND c.object_key=v.object_key AND c.origin_job_id=v.origin_job_id
  JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
  JOIN audio_assets a ON a.hash=v.hash AND a.r2_key=v.object_key AND a.bytes=v.bytes AND a.created_job_id=v.origin_job_id
  JOIN learning_lessons l ON l.id=v.lesson_id AND l.origin_job_id=v.origin_job_id
  WHERE ${"/*exact-hash*/"} AND ${canonical('l.completed_at')} AND l.completed_at<=?3
   AND /*voice-cohort*/
   AND /*lesson-cohort*/
   AND NOT EXISTS(SELECT 1 FROM audio_assets other WHERE other.r2_key=v.object_key AND other.hash<>v.hash)
   AND EXISTS(SELECT 1 FROM lesson_items i WHERE i.lesson_id=v.lesson_id AND
     (i.audio_hash_f=v.hash OR i.audio_hash_m=v.hash))
   AND NOT EXISTS(SELECT 1 FROM lesson_items i WHERE (i.audio_hash_f=v.hash OR i.audio_hash_m=v.hash)
    AND (i.lesson_id<>v.lesson_id OR i.learner_id<>l.user_id OR i.subject_id IS NOT l.subject_id OR i.stimulus<>'audio'
      OR i.audio_hash_f=i.audio_hash_m OR (CASE WHEN i.audio_hash_f=v.hash THEN 'f' ELSE 'm' END)<>v.voice_role
      OR NOT EXISTS(SELECT 1 FROM attempts t WHERE t.lesson_id=l.id AND t.item_id=i.item_id)))
   AND EXISTS(SELECT 1 FROM submissions s WHERE s.lesson_id=l.id)
   AND NOT EXISTS(SELECT 1 FROM submissions s WHERE s.lesson_id=l.id AND
    (s.learner_id<>l.user_id OR s.status<>'graded' OR NOT (${canonical('s.created_at')}) OR NOT (${canonical('s.graded_at')})
     OR s.created_at>?2 OR s.created_at>l.completed_at OR s.graded_at<s.created_at OR s.graded_at>?3
     OR EXISTS(SELECT 1 FROM assessment_work w WHERE w.submission_id=s.id AND w.phase IN ('handoff','linked'))
     OR EXISTS(SELECT 1 FROM ai_jobs j WHERE j.kind='assess' AND j.ref_id=s.id AND j.status IN ('queued','leased'))))
   AND NOT EXISTS(SELECT 1 FROM attempts t LEFT JOIN submissions s ON s.id=t.submission_id
    LEFT JOIN grades g ON g.id=t.current_grade_id AND g.attempt_id=t.id
    WHERE t.lesson_id=l.id AND (t.learner_id<>l.user_id OR t.subject_id IS NOT l.subject_id OR t.status<>'graded'
     OR s.id IS NULL OR s.lesson_id<>l.id OR s.learner_id<>l.user_id OR s.status<>'graded'
     OR g.id IS NULL OR g.result NOT IN ('correct','partial','incorrect') OR g.superseded_by IS NOT NULL
     OR EXISTS(SELECT 1 FROM disputes p WHERE (p.attempt_id=t.id OR p.grade_id=g.id)
      AND p.status IN ('open','rechecking','needs_human','item_void'))))
   AND /*prepared-cohort*/
`;

const ordinary="NOT EXISTS(SELECT 1 FROM goal_assignments g WHERE g.lesson_id=v.lesson_id) AND NOT EXISTS(SELECT 1 FROM lesson_engine_seals e WHERE e.lesson_id=v.lesson_id)";
function selected(includeGoal:boolean,includeLong=false){
  const voice="NOT EXISTS(SELECT 1 FROM listening_original_voices o WHERE o.hash=v.hash)";
  const long="EXISTS(SELECT 1 FROM listening_original_voices o JOIN scoped_long_audio_custody w ON w.hash=o.hash WHERE o.hash=v.hash AND o.object_key=v.object_key AND o.object_version=v.object_version AND o.byte_sha256=v.byte_sha256 AND w.lesson_id=v.lesson_id AND w.original_key=v.object_key AND w.original_version=v.object_version AND w.archive_version IS NOT NULL AND w.confirmed_at IS NOT NULL)";
  const sealedLong="EXISTS(SELECT 1 FROM lesson_engine_seals e JOIN ai_jobs j ON j.id=l.origin_job_id WHERE e.lesson_id=l.id AND e.goal_metadata_hash='' AND j.kind='plan' AND j.status='succeeded' AND coalesce(j.assignment_protocol,0)<>1 AND json_extract(j.context_snapshot,'$.audioLessonKeys')=1)";
  const goal="EXISTS(SELECT 1 FROM scoped_goal_retirement_lesson g WHERE g.lesson_id=v.lesson_id AND g.job_id=v.origin_job_id)";
  const cohort=[ordinary,...(includeGoal?[goal]:[]),...(includeLong?[sealedLong]:[])].map(x=>'('+x+')').join(' OR ');
  const prepared=includeLong?
    "NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE NOT json_valid(p.result) OR p.job_id=v.origin_job_id OR EXISTS(SELECT 1 FROM json_tree(p.result) WHERE type='text' AND value IN (v.hash,v.object_key)))":
    "NOT EXISTS(SELECT 1 FROM prepared_daily_plans p WHERE NOT json_valid(p.result) OR EXISTS(SELECT 1 FROM json_tree(p.result) WHERE key='audio' AND type='object'))";
  return eligibility.replace('/*lesson-cohort*/','('+cohort+')').replace('/*voice-cohort*/',includeLong?'(('+voice+') OR ('+long+'))':voice).replace('/*prepared-cohort*/',prepared);
}
function eligibleSql(includeGoal:boolean,includeLong=false){return selected(includeGoal,includeLong).replace('/*exact-hash*/','v.hash=?1');}
export async function selectScopedRetirementCohort(db:ScopedRetirementDb,at:Date,includeGoal=false,includeLong=false) {
  const [cutoff,stamp]=clock('',at).slice(1);
  const retry=await db.prepare(`SELECT hash FROM scoped_audio_retirements
    WHERE dispatched_at IS NOT NULL AND removed_at IS NULL AND (?1=1 OR NOT EXISTS(SELECT 1 FROM goal_assignments g WHERE g.lesson_id=scoped_audio_retirements.lesson_id)) AND (?2=1 OR NOT EXISTS(SELECT 1 FROM listening_original_voices o WHERE o.hash=scoped_audio_retirements.hash)) ORDER BY dispatched_at,hash LIMIT 1`).bind(Number(includeGoal),Number(includeLong)).first<{hash:string}>();
  const gathered=await db.prepare(`SELECT candidate.hash FROM (
    ${selected(includeGoal,includeLong).replace('/*exact-hash*/','1=1').replaceAll('?2','?1').replaceAll('?3','?2')}) candidate
    WHERE NOT EXISTS(SELECT 1 FROM scoped_audio_retirements t WHERE t.hash=candidate.hash AND t.dispatched_at IS NOT NULL)
    ORDER BY candidate.last_accepted_at,candidate.hash LIMIT 4`).bind(cutoff,stamp).all<{hash:string}>();
  return [...(retry?[retry.hash]:[]),...(gathered.results??[]).map(row=>row.hash)];
}

function clock(hash:string,at:Date){
  return [hash,new Date(+at-elapsed).toISOString(),at.toISOString()] as const;
}

export async function inspectScopedRetirement(db:ScopedRetirementDb,hash:string,at:Date,includeGoal=false,includeLong=false) {
  if(!/^[a-f0-9]{64}$/.test(hash)||!Number.isFinite(+at))return null;
  return db.prepare(eligibleSql(includeGoal,includeLong)).bind(...clock(hash,at)).first<ScopedRetirementRow>();
}

function isVerified(proof:ScopedRetirementProof) {
  return proof.exactStoreVerified===true&&proof.effectiveWriterExclusive===true&&
    proof.custodyCopiesAbsent===true&&proof.historyRestoreVerified===true;
}

function read(db:ScopedRetirementDb,hash:string) {
  return db.prepare('SELECT * FROM scoped_audio_retirements WHERE hash=?').bind(hash).first<ScopedRetirementRow>();
}

function match(row:ScopedRetirementRow,object:{key:string;version:string;size:number}|null) {
  return object?.key===row.object_key&&object.version===row.object_version&&object.size===row.bytes;
}

export type ProtectedCheckpoint={snapshotSha256:string;hash:string;objectVersion:string;evidenceHash:string;dispatchedAt:string};
export type LongAbsence={archiveKey:string;archiveVersion:string;originalDispatchedAt:string;archiveDispatchedAt:string;originalAbsentAt:string;archiveAbsentAt:string};
export type AbsenceReceipt=ProtectedCheckpoint & {lessonId:string;objectKey:string;observedAt:string;longCustody?:LongAbsence};
export type ScopedRetirementPort=Readonly<{
  mode:'synthetic-only'|'native-scoped-reviewed'; head(key:string):Promise<{key:string;version:string;size:number}|null>;
  delete(key:string):Promise<void>;
  exclusive?<T>(op:()=>Promise<T>):Promise<T>;
  verifyFreshGoal?(row:ScopedRetirementRow):Promise<boolean>;
  retireLong?(row:ScopedRetirementRow,checkpoint:ProtectedCheckpoint):Promise<LongAbsence|null>;
  protectBeforeDelete(row:ScopedRetirementRow):Promise<ProtectedCheckpoint|null>;
  readProtectedCheckpoint(row:ScopedRetirementRow):Promise<ProtectedCheckpoint|null>;
  recordConfirmedAbsence(receipt:AbsenceReceipt):Promise<string|boolean>;
}>;

function verifiedCheckpoint(row:ScopedRetirementRow,c:ProtectedCheckpoint|null):c is ProtectedCheckpoint {
  return !!c&&/^[a-f0-9]{64}$/.test(c.snapshotSha256)&&c.hash===row.hash&&c.objectVersion===row.object_version&&
    c.evidenceHash===row.evidence_hash&&c.dispatchedAt===row.dispatched_at;
}

async function settle(db:ScopedRetirementDb,port:ScopedRetirementPort,row:ScopedRetirementRow,at:Date,checkpoint:ProtectedCheckpoint|null) {
  if(!verifiedCheckpoint(row,checkpoint)||!row.dispatched_at||at.toISOString()<row.dispatched_at)return 'uncertain';
  const long=await db.prepare("SELECT 1 FROM listening_original_voices WHERE hash=?").bind(row.hash).first();
  if(long){
    const current=port.retireLong&&await inspectScopedRetirement(db,row.hash,at,!!port.verifyFreshGoal,true);
    if(!current||current.object_version!==row.object_version||current.last_accepted_at!==row.last_accepted_at)return 'uncertain';
  }
  const longCustody=long?await port.retireLong?.(row,checkpoint):undefined;
  if(long&&!longCustody||await port.head(row.object_key)!==null)return 'uncertain';
  const recorded=await port.recordConfirmedAbsence({...checkpoint,lessonId:row.lesson_id,objectKey:row.object_key,
      observedAt:at.toISOString(),...(longCustody&&{longCustody})});
  if(!recorded)return 'uncertain';
  const observed=typeof recorded==='string'?new Date(recorded):at;
  if(!Number.isFinite(+observed)||observed.toISOString()<row.dispatched_at||observed>at)return 'uncertain';
  await db.prepare(`UPDATE scoped_audio_retirements SET removed_at=? WHERE hash=? AND removed_at IS NULL
    AND dispatched_at IS NOT NULL AND evidence_hash=?`).bind(observed.toISOString(),row.hash,row.evidence_hash).run();
  return 'removed';
}

/** Offline transport rehearsal only; do not wire a real R2 binding to this
 * port. A deletion is dispatched once, only under actual exclusive custody
 * and independently verified history restoration. This function never
 * touches lessons, submissions, attempts, scores or error history. */
export function rehearseScopedRetirement(db:ScopedRetirementDb,port:ScopedRetirementPort,proof:ScopedRetirementProof,hash:string,at:Date){
  return port.mode==='synthetic-only'?executeScopedRetirement(db,port,proof,hash,at):Promise.resolve('held');
}

/** Internal managed writer only. Native authorization is supplied by the
 * non-public, default-off Worker adapter, not request payloads. */
export async function executeScopedRetirement(db:ScopedRetirementDb,port:ScopedRetirementPort,
  proof:ScopedRetirementProof,hash:string,at:Date){
  if(!['synthetic-only','native-scoped-reviewed'].includes(port.mode)||!isVerified(proof)||
     !/^[a-f0-9]{64}$/.test(hash)||!Number.isFinite(+at))return 'held';
  const retire=async()=>{
    let row=await read(db,hash);
    if(row?.removed_at)return 'removed';
    if(row?.dispatched_at){
      // Check a possible lost acknowledgement, never dispatch it twice. A
      // protected pre-delete checkpoint must already exist for this exact intent.
      return settle(db,port,row,at,await port.readProtectedCheckpoint(row));
    }
    const includeGoal=!!port.verifyFreshGoal,includeLong=!!port.retireLong;
    const eligible=eligibleSql(includeGoal,includeLong);
    const current=await inspectScopedRetirement(db,hash,at,includeGoal,includeLong);
    if(!current||current.goal&&!(await port.verifyFreshGoal?.(current))||!match(current,await port.head(current.object_key)))return 'held';
    const evidenceHash=await sha256Hex(JSON.stringify([current.hash,current.lesson_id,current.object_key,current.object_version,
      current.byte_sha256,current.bytes,current.last_accepted_at]));
    if(!row){
      await db.prepare(`INSERT INTO scoped_audio_retirements
        (hash,lesson_id,object_key,object_version,byte_sha256,bytes,evidence_hash,policy,last_accepted_at,prepared_at)
        SELECT hash,lesson_id,object_key,object_version,byte_sha256,bytes,?4,'accepted-submission-168h',last_accepted_at,?3
        FROM (${eligible}) candidate WHERE object_version=?5 AND last_accepted_at=?6
        ON CONFLICT DO NOTHING`).bind(...clock(hash,at),evidenceHash,current.object_version,current.last_accepted_at).run();
      row=await read(db,hash);
    }
    if(!row||row.evidence_hash!==evidenceHash||!match(row,await port.head(row.object_key)))return 'held';
    const dispatch=await db.prepare(`UPDATE scoped_audio_retirements SET dispatched_at=?3 WHERE hash=?1
      AND dispatched_at IS NULL AND evidence_hash=?4
      AND NOT EXISTS(SELECT 1 FROM scoped_audio_retirement_inflight f WHERE f.lesson_id=scoped_audio_retirements.lesson_id)
      AND EXISTS(SELECT 1 FROM (${eligible}) candidate
        WHERE candidate.object_version=scoped_audio_retirements.object_version
         AND candidate.last_accepted_at=scoped_audio_retirements.last_accepted_at)`)
      .bind(...clock(hash,at),evidenceHash).run();
    if(dispatch.meta.changes!==1)return 'held';
    const dispatched=await read(db,hash);
    if(!dispatched?.dispatched_at)return 'uncertain';
    // Persist the exact protected recovery checkpoint before even the simulated
    // DELETE. Neither a stale snapshot nor a lost checkpoint ACK authorizes it.
    const checkpoint=await port.protectBeforeDelete(dispatched);
    if(!verifiedCheckpoint(dispatched,checkpoint)||!match(dispatched,await port.head(dispatched.object_key)))return 'uncertain';
    const final=await inspectScopedRetirement(db,hash,at,includeGoal,includeLong);
    if(!final||final.goal&&!(await port.verifyFreshGoal?.(final))||final.object_version!==dispatched.object_version||final.last_accepted_at!==dispatched.last_accepted_at)
      return 'uncertain';
    if(!final.long)try{await port.delete(dispatched.object_key);}catch{}
    return settle(db,port,dispatched,at,checkpoint);

  };
  return port.mode==='synthetic-only'&&port.exclusive?port.exclusive(retire):retire();
}
