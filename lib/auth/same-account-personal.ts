import { householdSessionKey, type HouseholdBindings } from '../household.ts';
import { sha256Hex } from '../hash.ts';
import { presentedDigest } from '../speaking/owner-device.ts';
import { getSpeakingSelection } from '../speaking/self-declaration-context.ts';

type Db = {prepare(sql:string): {bind(...params:unknown[]): {first<T>():Promise<T|null>}}};

/** Current verified device for this account, with no legacy permit, other mailbox or stale selection.
 * Use this SQL again in the write to fence revocation between read and write.
 */
export async function sameAccountPersonalGuard(db:Db,env:HouseholdBindings,req:Request,owner:string) {
  const cookies=req.headers.get('cookie');
  const [house,digest,selection]=await Promise.all([
    householdSessionKey(req,env),
    presentedDigest(cookies,env.PROFILE_COOKIE_SECRET),
    getSpeakingSelection(db,cookies,env.PROFILE_COOKIE_SECRET,owner),
  ]);
  if (!house || !digest || !selection) return null;
  const guard = {
    sql: `EXISTS(SELECT 1 FROM speaking_owner_devices d
      JOIN speaking_declaration_contexts c ON c.context_digest=d.selection_digest AND c.profile_id=d.learner_id
      JOIN speaking_profile_verifications v ON v.learner_id=d.learner_id AND v.account_id=d.account_id
        AND v.generation=d.profile_generation AND v.verified_at IS NOT NULL
      JOIN speaking_adult_accounts p ON p.id=d.learner_id
      JOIN speaking_verified_accounts a ON a.id=d.account_id
      WHERE d.learner_id=? AND d.account_id=d.learner_id AND d.token_hash=? AND d.household_hash=?
        AND d.selection_digest=? AND d.revoked_at IS NULL
        AND min(d.expires_at,c.selected_until)>unixepoch('subsec')*1000)`,
    params:[owner,digest,await sha256Hex(house),selection.digest],
  };
  return await db.prepare('SELECT 1 WHERE '+guard.sql).bind(...guard.params).first() ? guard : null;
}
