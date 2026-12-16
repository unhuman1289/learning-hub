import { sameAccountPersonalGuard } from '../auth/same-account-personal.ts';
import type { HouseholdBindings } from '../household.ts';
import type { Db } from './service.ts';

type Viewer={id:string;role?:string|null;profileMode?:boolean};
export type CanonicalProfileAccess={sql:string;params:unknown[]};

/** Delegated progress/goal management is not authority over a private
 * profile. The shared household picker alone is not personal identity. */
export async function canonicalProfileAccess(db:Db,env:HouseholdBindings,req:Request,viewer:Viewer,learnerId:string):
  Promise<CanonicalProfileAccess|null> {
  if(viewer.id!==learnerId||new URL(req.url).searchParams.has('learner')||
      req.headers.get('X-LH-Profile')!==viewer.id||!['admin','learner'].includes(viewer.role??''))
    return null;
  if(!viewer.profileMode)return {sql:'1=1',params:[]};
  if(viewer.role!=='learner')return null;
  return sameAccountPersonalGuard(db,env,req,learnerId);
}
