import { canonicalProfileReachability } from './canonical-profile-reachability.ts';

// Mirrors householdProfileVisible without returning a mailbox address. The
// fixed alias belongs to our trusted queries, not a request parameter.
export const sharedProgressPickerSql=`u.status='active' AND
  ((length(u.id)=24 AND u.id GLOB 'prf_[a-f0-9]*' AND substr(u.id,5) NOT GLOB '*[^a-f0-9]*'
    AND u.email='profile+'||u.id||'@local.invalid')
    OR EXISTS(SELECT 1 FROM json_each((SELECT pins FROM canonical_profile_owner_allowlist)) j WHERE j.value=u.id))`;
export const sharedProgressBookSql=`s.status='active' AND s.system_kind IS NULL AND ${sharedProgressPickerSql}`;
export const sharedProgressPins=(ids?:string)=>canonicalProfileReachability(true,ids).pins;
