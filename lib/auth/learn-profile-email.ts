import { ApiError } from '../api-error.ts';
import { sha256Hex } from '../hash.ts';
import { householdSessionKey, readCookie, signValue, verifyValue, type HouseholdBindings } from '../household.ts';
import { newEmailCode, sendAuthEmail, type ResendBindings } from './email.ts';
import type { BriefBindings } from '../subjects/learn-profile-scope.ts';
import type { Db } from '../subjects/service.ts';

// Separate from Better Auth identifiers. No mailbox, plaintext code or bearer token in D1.
const purpose = 'lh-profile-email-v2';
const cookieName = 'lh_learn_identity';
const minute = 60_000;
const codeLife = 10 * minute;
const sessionLife = 15 * minute;
const tokenPattern = new RegExp(`^${purpose}:(code|session):[a-f0-9]{32}$`);
const random = () => crypto.randomUUID().replaceAll('-','');
type Bindings = BriefBindings & HouseholdBindings & ResendBindings;
type Guard = { sql: string; params: (string | number)[] };
const denied = () => new ApiError(403,'Mã không đúng, đã hết hạn hoặc đã được dùng. Hãy yêu cầu mã mới nếu cần.');
const held = () => new ApiError(429,'Bạn vừa yêu cầu nhiều mã. Vui lòng thử lại sau.');
const failed = () => new ApiError(503,'Chưa gửi được mã Hồ sơ học. Vui lòng thử lại sau.');

function header(req: Request, value: string, seconds: number) {
  return `${cookieName}=${encodeURIComponent(value)}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${seconds}${new URL(req.url).protocol==='https:' ? '; Secure' : ''}`;
}

async function token(env: Bindings, req: Request) {
  const value = await verifyValue(env.PROFILE_COOKIE_SECRET,readCookie(req.headers.get('cookie'),cookieName));
  return value && tokenPattern.test(value) ? value : null;
}

async function binding(env: Bindings, req: Request, nonce: string, accountVersion: string) {
  const house = await householdSessionKey(req,env);
  if (!house) throw denied();
  return sha256Hex(JSON.stringify([purpose,house,env.NOTEBOOK_LEARN_PROFILE_CHOICE,env.NOTEBOOK_LEARN_PROFILE_ACTIVATION,accountVersion,nonce]));
}

const sessionKey = async (nonce: string) => purpose + ':proof:' + await sha256Hex(nonce);
export async function identityGuard(env: Bindings, req: Request, accountVersion: string): Promise<Guard | null> {
  const signed = await token(env,req);
  if (!signed?.startsWith(purpose+':session:')) return null;
  const nonce = signed.split(':')[2];
  return {sql:`EXISTS(SELECT 1 FROM verification WHERE id=? AND identifier=? AND value=?
    AND expires_at>unixepoch('subsec')*1000)`,
    params:[await sessionKey(nonce),purpose,JSON.stringify({session:await binding(env,req,nonce,accountVersion)})]};
}

// Invalidate a pending challenge or a verified session before changing profiles.
export async function clearLearnIdentity(db: Db, env: Bindings, req: Request) {
  const signed = await token(env,req);
  if (!signed) return null;
  const nonce = signed.split(':')[2];
  const key = await sessionKey(nonce);
  await db.prepare(`DELETE FROM verification WHERE identifier=? AND id=?`).bind(purpose,key).run();
  return header(req,'',0);
}

export async function verifyEmail(db: Db, env: Bindings, req: Request, account: string, accountVersion: string, id: string, guard: Guard,
  action: { send: true } | { code: string }, now = Date.now()) {
  const secret = env.PROFILE_COOKIE_SECRET;
  if (!secret || secret.length<32) throw failed();
  const key = purpose+':limit:'+await sha256Hex(account);
  const seal = async (scope: string, code: string) =>
    (await signValue(secret,JSON.stringify([purpose,'challenge',scope,id,code]))).split('.').at(-1)!;
  if ('send' in action) {
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM) throw failed();
    const nonce=random(), proof=await sessionKey(nonce), scope=await binding(env,req,nonce,accountVersion);
    const code=newEmailCode(), digest=await seal(scope,code);
    // Keep only the five latest send times, across browsers, books and activation changes.
    const claimed = await db.prepare(`INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at)
      SELECT ?,?,json_object('times',json_array(?),'claim',?),?,?,? WHERE ${guard.sql}
      ON CONFLICT(id) DO UPDATE SET value=json_object('claim',json_extract(excluded.value,'$.claim'),
        'times',json_insert(CASE WHEN json_array_length(value,'$.times')>=5
          THEN json_remove(value,'$.times[0]') ELSE value END,'$.times[#]',excluded.updated_at)->'$.times'),
        updated_at=excluded.updated_at,expires_at=excluded.expires_at
      WHERE identifier=excluded.identifier AND updated_at<=? AND
        (json_array_length(value,'$.times')<5 OR json_extract(value,'$.times[0]')<=?)
      RETURNING id`).bind(key,purpose,now,proof,now+60*minute,now,now,...guard.params,now-minute,now-60*minute).first();
    if (!claimed) throw held();
    // Resolve the address only for this explicit delivery. Refuse stale mappings.
    const recipient=await db.prepare(`SELECT email FROM user WHERE id=? AND ${guard.sql}`)
      .bind(account,...guard.params).first<{email:string}>();
    if (!recipient) throw denied();
    const pending=JSON.stringify({digest,attempts:0});
    const message='Mã Hồ sơ học của bạn là '+code+'. Mã dùng một lần trong 10 phút trên trình duyệt vừa yêu cầu. Không chia sẻ mã. Nếu bạn không yêu cầu, hãy bỏ qua thư này.';
    try {
      await sendAuthEmail(env,{to:recipient.email,subject:'Xác minh Hồ sơ học',text:message,html:'<p>'+message+'</p>'});
    } catch { throw failed(); }
    const saved=await db.prepare(`INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at)
      SELECT ?,?,?,?,?,? WHERE ${guard.sql} AND EXISTS(SELECT 1 FROM verification
        WHERE id=? AND identifier=? AND json_extract(value,'$.claim')=?) RETURNING id`)
      .bind(proof,purpose,pending,now+codeLife,now,now,...guard.params,key,purpose,proof).first();
    if (!saved) throw failed();
    return header(req,await signValue(secret,purpose+':code:'+nonce),codeLife/1000);
  }
  const signed=await token(env,req);
  if (!signed?.startsWith(purpose+':code:') || !/^\d{6}$/.test(action.code)) throw denied();
  const nonce=signed.split(':')[2], proof=await sessionKey(nonce), scope=await binding(env,req,nonce,accountVersion);
  const digest=await seal(scope,action.code), session=JSON.stringify({session:scope});
  // A single conditional update counts guesses and consumes the correct code once.
  const row=await db.prepare(`UPDATE verification SET updated_at=?,
    expires_at=CASE WHEN json_extract(value,'$.digest')=? THEN ? ELSE expires_at END,
    value=CASE WHEN json_extract(value,'$.digest')=? THEN ?
      ELSE json_set(value,'$.attempts',json_extract(value,'$.attempts')+1) END
    WHERE id=? AND identifier=? AND expires_at>? AND json_valid(value)
      AND json_extract(value,'$.attempts')<5 AND ${guard.sql}
      AND EXISTS(SELECT 1 FROM verification v WHERE v.id=? AND v.identifier=? AND json_extract(v.value,'$.claim')=?)
    RETURNING value`).bind(now,digest,now+sessionLife,digest,session,proof,purpose,now,...guard.params,key,purpose,proof)
    .first<{value:string}>();
  if (row?.value!==session) throw denied();
  return header(req,await signValue(secret,purpose+':session:'+nonce),sessionLife/1000);
}
