import {createAudioObject} from './create.ts';
import {readVerifiedAudioBytes} from './content-receipt.ts';
import type {OriginalListeningVoice} from './listening-original-voices.ts';

type Statement={bind(...values:unknown[]):Statement;run():Promise<unknown>;first<T>():Promise<T|null>};
export type LongCustodyDb={prepare(sql:string):Statement};
export type LongCustodyRow={
  hash:string;lesson_id:string;original_key:string;original_version:string;archive_key:string;claimed_at:string;
  archive_version:string|null;confirmed_at:string|null;original_delete_dispatched_at:string|null;archive_delete_dispatched_at:string|null;
  original_absent_at:string|null;archive_absent_at:string|null;
};
type Bucket=Pick<R2Bucket,'get'|'put'>;
const changed=(result:unknown)=>(result as {meta?:{changes?:number}})?.meta?.changes===1;

export async function readLongCustody(db:LongCustodyDb,hash:string){
  return db.prepare('SELECT * FROM scoped_long_audio_custody WHERE hash=?').bind(hash).first<LongCustodyRow>();
}
export function matchesLongCustody(row:LongCustodyRow|null,voice:OriginalListeningVoice,lessonId:string,archiveKey:string){
  return !!row&&row.hash===voice.hash&&row.lesson_id===lessonId&&row.original_key===voice.object_key&&
    row.original_version===voice.object_version&&row.archive_key===archiveKey;
}

/** Never adopt a pre-existing, untracked archive or repeat an uncertain PUT.
 * The only writer claim is permanent. A completed archive is read-only. */
export async function ensureScopedLongArchive(db:LongCustodyDb,bucket:Bucket,voice:OriginalListeningVoice,
  lessonId:string,archiveKey:string,at:Date):Promise<LongCustodyRow|null>{
  let row=await readLongCustody(db,voice.hash);
  if(!row){
    const original=await readVerifiedAudioBytes(bucket,voice.object_key,voice.bytes,voice.byte_sha256,voice.object_version);
    if(!original)return null;
    const claim=await db.prepare(`INSERT INTO scoped_long_audio_custody(hash,lesson_id,original_key,original_version,archive_key,claimed_at)
      SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM scoped_audio_retirements WHERE hash=?)
      ON CONFLICT DO NOTHING`).bind(voice.hash,lessonId,voice.object_key,voice.object_version,archiveKey,at.toISOString(),voice.hash).run();
    if(changed(claim)){
      // Existing object after a claim does not prove ours. A lost response
      // similarly leaves the durable claim unresolved, never creates again.
      const copy=await createAudioObject(bucket,{kind:'archiveVoice',key:archiveKey,bytes:original});
      if(!copy?.version||!await readVerifiedAudioBytes(bucket,archiveKey,voice.bytes,voice.byte_sha256,copy.version))return null;
      await db.prepare(`UPDATE scoped_long_audio_custody SET archive_version=?,confirmed_at=? WHERE hash=?
        AND archive_version IS NULL AND NOT EXISTS(SELECT 1 FROM scoped_audio_retirements WHERE hash=?)`)
        .bind(copy.version,at.toISOString(),voice.hash,voice.hash).run();
    }
    row=await readLongCustody(db,voice.hash);
  }
  if(!matchesLongCustody(row,voice,lessonId,archiveKey)||!row?.archive_version||!row.confirmed_at||
      row.original_delete_dispatched_at||row.archive_delete_dispatched_at)return null;
  return await readVerifiedAudioBytes(bucket,row.archive_key,voice.bytes,voice.byte_sha256,row.archive_version)?row:null;
}

/** Only a fully confirmed original + archive absence may retire a waveform.
 * The metadata and immutable write witness remain in the protected backup. */
export function historyOnlyLongVoice(snapshot:{tables:Record<string,Record<string,unknown>[]>},hash:string){
  const row=snapshot.tables.scoped_long_audio_custody?.find(r=>r.hash===hash) as LongCustodyRow|undefined;
  const retired=snapshot.tables.scoped_audio_retirements?.find(r=>r.hash===hash);
  const iso=(value:unknown)=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
  return !!row&&!!retired?.removed_at&&row.lesson_id===retired.lesson_id&&row.original_key===retired.object_key&&
    row.original_version===retired.object_version&&!!row.archive_version&&!!row.original_absent_at&&!!row.archive_absent_at&&
    /^listening-custody\/v1\/[^/]+\/[^/]+\/voices\/[^/]+\/[a-f0-9]{64}\.wav$/.test(row.archive_key)&&
    row.archive_key.endsWith('/voices/'+encodeURIComponent(row.original_version)+'/'+hash+'.wav')&&
    [retired.dispatched_at,retired.removed_at,row.claimed_at,row.confirmed_at,row.original_delete_dispatched_at,row.archive_delete_dispatched_at,row.original_absent_at,row.archive_absent_at].every(iso)&&
    row.confirmed_at!>=row.claimed_at&&row.original_delete_dispatched_at!>=row.confirmed_at!&&row.archive_delete_dispatched_at!>=row.confirmed_at!&&
    row.original_delete_dispatched_at!>=String(retired.dispatched_at)&&row.archive_delete_dispatched_at!>=String(retired.dispatched_at)&&
    !!row.original_delete_dispatched_at&&!!row.archive_delete_dispatched_at&&
    row.original_absent_at>=row.original_delete_dispatched_at&&row.archive_absent_at>=row.archive_delete_dispatched_at&&
    String(retired.removed_at)>=row.original_absent_at&&String(retired.removed_at)>=row.archive_absent_at;
}
