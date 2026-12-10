import { ApiError } from '../api-error.ts';
import { sha256Hex } from '../hash.ts';
import type { EvidenceDb as Db } from '../evidence/submit.ts';

type Viewer={id:string;role?:string|null;status?:string|null;profileMode?:boolean};
const denied=()=>new ApiError(403,'Cần xác nhận của chủ Learn.');

function configured(raw:string|undefined){
  if(!raw)return null;
  try {
    const value=JSON.parse(raw);
    return value && Object.keys(value).length===2 && typeof value.ownerId==='string' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(value.ownerId) && typeof value.sha256==='string' &&
      /^[a-f0-9]{64}$/.test(value.sha256) ? value as {ownerId:string;sha256:string} : null;
  }
  catch{return null;}
}

export async function bundleOwnerSetup(db:Db,user:Viewer|null,binding:string|undefined){
  const cfg=configured(binding);
  if(!cfg || !user || user.id!==cfg.ownerId || user.role!=='admin' || user.status!=='active')return null;
  if(user.profileMode && !await db.prepare("SELECT 1 FROM household_settings WHERE id=1 AND nullif(manage_pin_sha256,'') IS NOT NULL").bind().first())
    return null;
  return cfg;
}

/** Separate high-entropy owner proof is required even if a household can
 * unlock the shared admin cookie. The proof and digest are never persisted here. */
export async function requireBundleOwner(db:Db,user:Viewer|null,binding:string|undefined,proof:string){
  const cfg=await bundleOwnerSetup(db,user,binding);
  if(!cfg || !/^[a-f0-9]{64}$/.test(proof))throw denied();
  const actual=await sha256Hex(proof);
  let different=0;
  for(let i=0;i<64;i++)different|=actual.charCodeAt(i)^cfg.sha256.charCodeAt(i);
  if(different!==0)throw denied();
}

/** Default public references are on for every active profile. The owner can
 * stop them for one profile; that stop is the only row ever written here.
 * Turning a profile back on deletes the stop and never records an approval,
 * age or consent. A backup restore never loosens stops (lib/backup-contract.mjs). */
export async function bundleGrantProfiles(db:Db){
  const {results=[]}=await db.prepare(`SELECT u.id,coalesce(nullif(cfg.display_name,''),u.name) AS name,
    CASE WHEN g.approved=0 THEN 1 ELSE 0 END AS optedOut
    FROM user u LEFT JOIN learner_settings cfg ON cfg.user_id=u.id
    LEFT JOIN reviewed_public_source_grants g ON g.learner_id=u.id
    WHERE u.status='active' OR g.approved=0 ORDER BY name,u.id`).bind().all<{id:string;name:string;optedOut:0|1}>();
  return results;
}

export async function setBundleGrant(db:Db,ownerId:string,learnerId:string,enabled:boolean){
  if(enabled){
    if(!await db.prepare("SELECT 1 FROM user WHERE id=?").bind(learnerId).first())
      throw new ApiError(422,'Không tìm thấy hồ sơ này.');
    await db.prepare('DELETE FROM reviewed_public_source_grants WHERE learner_id=?').bind(learnerId).run();
    return {optedOut:false};
  }
  const changed=await db.prepare(`INSERT INTO reviewed_public_source_grants(learner_id,approved,acted_by,acted_at)
    SELECT u.id,0,?,? FROM user u WHERE u.id=?
    ON CONFLICT(learner_id) DO UPDATE SET approved=0,acted_by=excluded.acted_by,acted_at=excluded.acted_at
    RETURNING approved`)
    .bind(ownerId,new Date().toISOString(),learnerId).first<{approved:number}>();
  if(!changed)throw new ApiError(422,'Không tìm thấy hồ sơ này.');
  return {optedOut:true};
}

export async function bundleUsePaused(db:Db) {
  return Boolean(await db.prepare("SELECT 1 FROM reviewed_public_source_control WHERE id=1 AND paused=1").bind().first());
}

export async function setBundleUsePaused(db:Db,ownerId:string,paused:boolean) {
  await db.prepare(`INSERT INTO reviewed_public_source_control(id,paused,acted_by,acted_at) VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET paused=excluded.paused,acted_by=excluded.acted_by,acted_at=excluded.acted_at`)
    .bind(Number(paused),ownerId,new Date().toISOString()).run();
  return {paused};
}
