import type {EvidenceDb} from '../evidence/submit.ts';
import {type AudioReadBucket,readVerifiedAudioBytes} from './content-receipt.ts';
import {matchesScopedAudioObject} from './lesson-key.mjs';

export type ScopedAudioVersion={
  hash:string; lesson_id:string; object_key:string; object_version:string; byte_sha256:string; bytes:number;
  voice_role:'f'|'m'; origin_job_id:string; duration_ms:number; lang:string; rate:number; voices:string;
};

export function insertScopedAudioVersion(db:Pick<EvidenceDb,'prepare'>,input:Omit<ScopedAudioVersion,'duration_ms'|'lang'|'rate'|'voices'>) {
  return db.prepare(`INSERT INTO scoped_audio_versions
    (hash,lesson_id,object_key,object_version,byte_sha256,bytes,voice_role,origin_job_id)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(hash) DO NOTHING`)
    .bind(input.hash,input.lesson_id,input.object_key,input.object_version,input.byte_sha256,input.bytes,input.voice_role,input.origin_job_id);
}

export async function readScopedAudioVersion(db:Pick<EvidenceDb,'prepare'>,hash:string,lessonId:string,role?:'f'|'m') {
  const saved=await db.prepare(`SELECT v.*,a.duration_ms,a.lang,a.rate,a.voices FROM scoped_audio_versions v
    JOIN audio_assets a ON a.hash=v.hash AND a.r2_key=v.object_key AND a.bytes=v.bytes AND a.created_job_id=v.origin_job_id
    JOIN audio_asset_digests d ON d.hash=v.hash AND d.byte_sha256=v.byte_sha256
    WHERE v.hash=? AND v.lesson_id=? AND (? IS NULL OR v.voice_role=?)`)
    .bind(hash,lessonId,role??null,role??null).first<ScopedAudioVersion>();
  return saved&&saved.object_key.startsWith('audio/'+lessonId+'/')&&matchesScopedAudioObject(hash,saved.object_key,lessonId)?saved:null;
}

export async function verifiedScopedAudioVersion(db:Pick<EvidenceDb,'prepare'>,bucket:AudioReadBucket,hash:string,lessonId:string,role?:'f'|'m'){
  const row=await readScopedAudioVersion(db,hash,lessonId,role);
  return row&&await readVerifiedAudioBytes(bucket,row.object_key,row.bytes,row.byte_sha256,row.object_version)?row:null;
}
