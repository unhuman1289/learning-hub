import {env} from 'cloudflare:workers';
import {storage} from '../../../../../db/storage';
import {getHubUser} from '../../../../../lib/auth/session';
import {sameAccountPersonalGuard} from '../../../../../lib/auth/same-account-personal';
import {apiFailure} from '../../../../../lib/api-error';
import {readBoundedText} from '../../../../../lib/mcp/body';
import {localFractionGrant,localFractionAuthority,localFractionConsentStatus,changeLocalFractionConsent} from '../../../../../lib/lesson-v2/local-fraction-grant';

const headers={'Cache-Control':'private, no-store'};
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers});
const unavailable=()=>reply({available:false},404);

async function scope(req:Request) {
  const grant=localFractionGrant(env.LEARN_LOCAL_FRACTION_GRANT);
  if (!grant || new URL(req.url).searchParams.size) return;
  const db=storage();
  const user=await getHubUser(db);
  if (!user || user.id!==grant.adult || req.headers.get('X-LH-Profile')!==user.id ||
      !await localFractionAuthority(db,grant)) return;
  // Household management clears personal proof; use the approved persisted admin's
  // signed-in adult device. A household PIN or a selected profile alone is not proof.
  const actor = user.profileMode
    ? user.role==='learner' ? await sameAccountPersonalGuard(db,env,req,grant.adult) : null
    : user.role==='admin' ? {sql:'1',params:[]} : null;
  return {db,grant,actor};
}

export async function GET(req:Request) {
  try {
    const current=await scope(req);
    if (!current) return unavailable();
    if (!current.actor) return reply({available:true,verify:true});
    const form=await localFractionConsentStatus(current.db,current.grant);
    return form ? reply({available:true,...form}) : unavailable();
  } catch(error) {
    return apiFailure(error,'Chưa mở được quyền ôn phân số.',headers);
  }
}

export async function PATCH(req:Request) {
  try {
    const input=await readBoundedText(req,512);
    if (input===null) return reply({error:'Dữ liệu quá dài.'},413);
    if (req.headers.get('origin')!==new URL(req.url).origin) return unavailable();
    const current=await scope(req);
    if (!current) return unavailable();
    if (!current.actor) return reply({error:'Hãy xác minh trên chính hồ sơ của bạn.'},403);
    let data;
    try {data=JSON.parse(input);} catch { return reply({error:'Dữ liệu không hợp lệ.'},400); }
    if (!data || typeof data!=='object' || Object.keys(data).length!==2 ||
        typeof data.enabled!=='boolean' || typeof data.revision!=='string' ||
        !/^(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(data.revision)) return reply({error:'Dữ liệu không hợp lệ.'},400);
    return reply({available:true,...await changeLocalFractionConsent(current.db,current.grant,data.enabled,data.revision,current.actor)});
  } catch(error) {
    return apiFailure(error,'Chưa lưu được quyền ôn phân số.',headers);
  }
}
