/** Durable prerequisite to make a protected profile available later. This does
 * not authorize any read/edit: the actual route still requires current owner
 * authentication. SQLite aliases are fixed here and never accept user input. */
export function canonicalProfileReachability(sharedHousehold:boolean,legacyIds?:string){
  const active="EXISTS(SELECT 1 FROM user u WHERE u.id=s.learner_id AND u.status='active' AND u.role IN ('admin','learner'))";
  const pins=JSON.stringify((legacyIds??'').split(',').map(id=>id.trim()).filter(Boolean));
  if(!sharedHousehold)return {sql:active,pins};
  // A personally verified account can't use a picker-only placeholder address
  // (@local.invalid). It therefore also needs the existing picker allowlist.
  return {pins,sql:`${active} AND EXISTS(SELECT 1 FROM json_each((SELECT pins FROM canonical_profile_owner_allowlist)) j
      WHERE j.value=s.learner_id)
    AND EXISTS(SELECT 1 FROM speaking_profile_verifications v
      JOIN speaking_adult_accounts p ON p.id=v.learner_id
      JOIN speaking_verified_accounts a ON a.id=v.account_id
      WHERE v.learner_id=s.learner_id AND v.account_id=v.learner_id AND v.verified_at IS NOT NULL)`};
}
export const canonicalProfileOwnerAllowlistCte='canonical_profile_owner_allowlist(pins) AS (SELECT ?)';
